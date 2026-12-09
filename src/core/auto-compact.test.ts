// auto-compact.test.ts — kernel 轨发送前压缩谓词/估算/入口单测（批次 4）
// maybeCompactBeforeSend 用 mock session（不碰真引擎）；真实压缩管线见 auto-compact.integration.test.ts
import { describe, expect, test } from "bun:test";
import {
  shouldCompactBeforeSend, clampedRequestMaxTokens, estimateContextTokensCjk,
  maybeCompactBeforeSend, recordCompactionEvent, compactionLog,
  AUTO_COMPACT_USAGE_RATIO, MIN_USABLE_OUTPUT_TOKENS,
} from "./auto-compact";

describe("shouldCompactBeforeSend 双条件", () => {
  test("条件①：占用 > 0.8×window 触发；等于不触发", () => {
    expect(shouldCompactBeforeSend(128001, 160000)).toBe(true);
    expect(shouldCompactBeforeSend(128000, 160000)).toBe(false);
    expect(shouldCompactBeforeSend(0, 160000)).toBe(false);
  });

  test("窗口非法 → 永不触发（contextWindow 缺失的模型安全跳过）", () => {
    expect(shouldCompactBeforeSend(1e9, 0)).toBe(false);
    expect(shouldCompactBeforeSend(1e9, -1)).toBe(false);
  });

  test("条件②：clamp 后输出预算 < min(标称, 8192) 触发（小窗口模型的真实受益区间）", () => {
    // w=32000：used=20000（62.5%，条件①未达），但 32000-20000-4096=7904 → clamp 后预算 7904 < 8192 → 触发
    expect(shouldCompactBeforeSend(20000, 32000, 32768)).toBe(true);
    // 同窗口 used=19500：clamp 后 8404 ≥ 8192 → 不触发（条件②边界）
    expect(shouldCompactBeforeSend(19500, 32000, 32768)).toBe(false);
    // 同水位但无标称输出信息 → 条件②跳过、条件①未达 → 不触发
    expect(shouldCompactBeforeSend(20000, 32000, undefined)).toBe(false);
    // 大窗口高水位但 <80%：clamp 后预算仍充裕 → 不触发
    expect(shouldCompactBeforeSend(127000, 160000, 32768)).toBe(false);
    // 水位极低 → 不触发
    expect(shouldCompactBeforeSend(1000, 160000, 32768)).toBe(false);
  });

  test("clampedRequestMaxTokens 与 pi-ai 1.8 simple-options.js 逐式一致", () => {
    // 低水位：room = window - used - max(4096, ceil(used*0.15))，取 min(标称, room)
    expect(clampedRequestMaxTokens(1000, 160000, 32768)).toBe(32768); // room 充足 → 标称原样
    expect(clampedRequestMaxTokens(1000, 160000, 999999)).toBe(Math.min(999999, 160000 - 1000 - 4096));
    // 高水位：ratio margin 挤不进 → 只留固定余量且封顶 32768
    const clamped = clampedRequestMaxTokens(158000, 160000, 64000);
    expect(clamped).toBe(Math.max(1, Math.min(32768, 160000 - 158000 - 4096))); // = max(1, min(32768, -2048)) = 1
    expect(clamped).toBe(1);
  });
});

describe("estimateContextTokensCjk（CJK 加权 ≈1 tok/字 vs pi chars/3.5 的 0.29）", () => {
  test("中文按权重计：6000 汉字 ≈ 6000 tok（pi 口径只有 ~1714，低估 3.5 倍）", () => {
    const zh = "工".repeat(6000);
    const est = estimateContextTokensCjk([{ role: "user", content: zh }]);
    expect(est).toBe(6000);
    expect(Math.ceil(zh.length / 3.5)).toBeLessThan(est / 3); // pi 口径显著低估（触发 kernel 轨存在的理由）
  });

  test("英文按 chars/4、图片固定 4800 当量、assistant 计 text+thinking+toolCall", () => {
    expect(estimateContextTokensCjk([{ role: "user", content: "a".repeat(400) }])).toBe(100);
    expect(estimateContextTokensCjk([{ role: "user", content: [{ type: "image", data: "x" }] }])).toBe(1200);
    const msg = { role: "assistant", content: [
      { type: "text", text: "汉".repeat(800) },
      { type: "thinking", thinking: "a".repeat(400) },
      { type: "toolCall", name: "read", arguments: { path: "/x/y".padEnd(200, "b") } },
    ] };
    const est = estimateContextTokensCjk([msg]);
    expect(est).toBe(800 + 100 + Math.ceil(("read".length + JSON.stringify(msg.content[2].arguments).length) / 4));
  });

  test("toolResult 计入；system 不计入（与对话投影口径一致）", () => {
    expect(estimateContextTokensCjk([{ role: "toolResult", content: "汉".repeat(400) }])).toBe(400);
    expect(estimateContextTokensCjk([{ role: "system", content: "汉".repeat(40000) }])).toBe(0);
    expect(estimateContextTokensCjk([])).toBe(0);
  });
});

// ---- mock session：只实现 maybeCompactBeforeSend 触碰的面 ----
function mockSession(opts: {
  tokens?: number | null; contextWindow?: number; maxTokens?: number;
  messages?: any[]; streaming?: boolean; compactError?: Error;
}) {
  const calls: { compact: number } = { compact: 0 };
  return {
    calls,
    agent: { state: { isStreaming: Boolean(opts.streaming), model: { contextWindow: opts.contextWindow, maxTokens: opts.maxTokens, provider: "mock", id: "mock-model" } } },
    getContextUsage: () => ({ tokens: opts.tokens === undefined ? null : opts.tokens, contextWindow: opts.contextWindow ?? 0, percent: null }),
    sessionManager: { buildSessionContext: () => ({ messages: opts.messages ?? [] }) },
    compact: async () => {
      if (opts.compactError) throw opts.compactError;
      calls.compact++;
      return { summary: "s", firstKeptEntryId: "e1", tokensBefore: 999 };
    },
  } as any;
}

describe("maybeCompactBeforeSend（kernel 轨入口）", () => {
  const LONG = [{ role: "user", content: "汉".repeat(20000) }]; // 20000 tok

  test("条件②路径+CJK兜底：引擎口径低估时按估算判定并压缩", async () => {
    const s = mockSession({ tokens: 1714, contextWindow: 32000, maxTokens: 32768, messages: LONG }); // 引擎口径 1714（chars/3.5 低估）；w=32000 → 62.5% 条件①不达，clamp 后 7904<8192 条件②达
    await maybeCompactBeforeSend("k1", s);
    expect(s.calls.compact).toBe(1);
    expect(compactionLog.get("k1")?.reason).toBe("kernel-before-send");
    expect(compactionLog.get("k1")?.tokensBefore).toBe(20000);
  });

  test("引擎口径高于估算时取 max（引擎值触发）", async () => {
    const s = mockSession({ tokens: 150000, contextWindow: 160000, maxTokens: 32768, messages: LONG });
    await maybeCompactBeforeSend("k2", s);
    expect(s.calls.compact).toBe(1);
    expect(compactionLog.get("k2")?.tokensBefore).toBe(150000);
  });

  test("水位低/空会话/busy/无窗口模型 → 不压缩", async () => {
    const low = mockSession({ tokens: 1000, contextWindow: 32000, maxTokens: 32768, messages: [{ role: "user", content: "汉".repeat(1000) }] });
    await maybeCompactBeforeSend("k3", low);
    expect(low.calls.compact).toBe(0);

    const empty = mockSession({ tokens: null, contextWindow: 160000, messages: [] });
    await maybeCompactBeforeSend("k4", empty); // tokens null + 无消息 → used=0
    expect(empty.calls.compact).toBe(0);

    const busy = mockSession({ tokens: 150000, contextWindow: 160000, messages: LONG, streaming: true });
    await maybeCompactBeforeSend("k5", busy);
    expect(busy.calls.compact).toBe(0);

    const noWindow = mockSession({ tokens: 999999, contextWindow: 0, messages: LONG });
    await maybeCompactBeforeSend("k6", noWindow);
    expect(noWindow.calls.compact).toBe(0);
  });

  test("compact 抛错 → 吞掉继续（不阻塞发送），时间戳不落", async () => {
    const s = mockSession({ tokens: 150000, contextWindow: 160000, messages: LONG, compactError: new Error("boom") });
    await expect(maybeCompactBeforeSend("k7", s)).resolves.toBeUndefined();
    expect(compactionLog.get("k7")?.reason).not.toBe("kernel-before-send");
  });

  test("recordCompactionEvent：start 只打日志不落时间戳；end 落记录", () => {
    expect(recordCompactionEvent("k8", { type: "compaction_start", reason: "threshold" })).toBeUndefined();
    expect(compactionLog.get("k8")).toBeUndefined();
    const rec = recordCompactionEvent("k8", { type: "compaction_end", reason: "threshold", result: { tokensBefore: 99000 }, aborted: false });
    expect(rec?.reason).toBe("threshold");
    expect(rec?.tokensBefore).toBe(99000);
    expect(compactionLog.get("k8")?.at).toBeTruthy();
  });

  test("常量与 Wa-PiAgent 对齐", () => {
    expect(AUTO_COMPACT_USAGE_RATIO).toBe(0.8);
    expect(MIN_USABLE_OUTPUT_TOKENS).toBe(8192);
  });
});
