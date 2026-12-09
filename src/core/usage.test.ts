// usage.test.ts — 单轮成本采样（自 core/agent.ts 拆出的 usage.ts 针对性单测）
import { describe, expect, test } from "bun:test";
import { lastUsageOf, sampleUsage } from "./usage";

describe("sampleUsage（pi SDK 字段名不统一，全兼容）", () => {
  test("首采（无 prev）：model 拼 provider/model 且剥前导斜杠；tokens 兜 0", () => {
    const u = sampleUsage(undefined, { provider: "zai", model: "glm-5.2", usage: { input: 100, output: 42 } });
    expect(u).toEqual({ model: "zai/glm-5.2", inTok: 100, outTok: 42, ms: 0 });
  });
  test("字段名变体：inputTokens/outputTokens、promptTokens/completionTokens 全认", () => {
    expect(sampleUsage(undefined, { usage: { inputTokens: 7, outputTokens: 3 } })).toMatchObject({ inTok: 7, outTok: 3 });
    expect(sampleUsage(undefined, { usage: { promptTokens: 9, completionTokens: 4 } })).toMatchObject({ inTok: 9, outTok: 4 });
  });
  test("有 prev：新消息 model 优先（原内联逻辑），缺字段沿 prev（tokens/ms）", () => {
    const prev = { model: "zai/glm-5.2", inTok: 100, outTok: 42, ms: 1234 };
    const u = sampleUsage(prev, { provider: "zai", model: "glm-5.3-flash", usage: {} });
    expect(u).toEqual({ model: "zai/glm-5.3-flash", inTok: 100, outTok: 42, ms: 1234 }); // model 新值优先；usage 空对象 → tokens 兜 prev，ms 沿 prev
    const u2 = sampleUsage(prev, { usage: {} }); // 新消息无 provider/model → 沿 prev.model
    expect(u2.model).toBe("zai/glm-5.2");
  });
  test("provider 为空 → model 无前导斜杠；非法数值兜 0", () => {
    expect(sampleUsage(undefined, { model: "m", usage: { input: "abc" } }).model).toBe("m");
    expect(sampleUsage(undefined, { usage: { input: "abc" } }).inTok).toBe(0);
  });
});

test("lastUsageOf：会话级成本表 Map（message_end 写入 / finishArtifact 与 dispose 读取清理）", () => {
  const key = `usage-test-${Math.random().toString(36).slice(2, 8)}`;
  lastUsageOf.set(key, sampleUsage(undefined, { provider: "zai", model: "glm-5.2", usage: { input: 1, output: 2 } }));
  expect(lastUsageOf.get(key)!.inTok).toBe(1);
  lastUsageOf.delete(key);
  expect(lastUsageOf.has(key)).toBe(false);
});
