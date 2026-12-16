// watchdog.test.ts — 看门狗强杀/拨表/重武装（createWatchdog 工厂 + 短预算注入，不用 mock timer）
// 自 core/agent.ts 拆出的 watchdog.ts 针对性单测：依赖（会话表/错误表/emit）显式注入，可直测强杀路径。
import { describe, expect, test } from "bun:test";
import { createWatchdog } from "./watchdog";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(budgets?: { toolMs?: number; idleMs?: number; tickMs?: number }) {
  const sessions = new Map<string, AgentSession>();
  const lastErrorOf = new Map<string, string>();
  const frames: any[] = [];
  const wd = createWatchdog({
    sessions, lastErrorOf,
    emit: (f: any) => frames.push(f),
    budgets: budgets ?? { tickMs: 20, idleMs: 80 },
  });
  return { sessions, lastErrorOf, frames, wd };
}
const mkSession = () => {
  const calls = { abort: 0, dispose: 0 };
  const s = {
    agent: { state: { isStreaming: true } },
    abort: async () => { calls.abort++; },
    dispose: () => { calls.dispose++; },
  } as any;
  return { s: s as AgentSession, calls };
};

describe("看门狗强杀路径", () => {
  test("无进展超档 → abort+dispose+会话表摘除+error/done 终态帧+中断标记", async () => {
    const { sessions, lastErrorOf, frames, wd } = setup();
    const { s, calls } = mkSession();
    const key = "wd-kill-1";
    sessions.set(key, s);
    wd.watchStart(key);
    await sleep(400); // tick 20ms / idle 预算 80ms → 必判死
    expect(sessions.has(key)).toBe(false);      // 会话表摘除
    expect(calls.abort).toBe(1);
    expect(calls.dispose).toBe(1);
    expect(lastErrorOf.get(key)).toContain("看门狗");
    expect(lastErrorOf.get(key)).toContain("80ms"); // 预算文案按实际大小选单位
    const types = frames.filter((f) => f.key === key).map((f) => f.type);
    expect(types).toEqual(["error", "done"]);   // error + done 终态帧（顺序固定）
    expect(wd.isAborted(key)).toBe(true);       // 收尾处理器不当作正常完成
  });
  test("强杀用的 key 是裸 key（不带 #seq，与原实现一致）", async () => {
    const { frames, wd } = setup();
    const { s } = mkSession();
    const key = "wd-kill-2";
    wd.watchStart(key);
    void s;
    await sleep(400);
    expect(frames[0].key).toBe(key);
  });
});

describe("拨表与档位", () => {
  test("watchTouch 持续拨表 → 不判死；停下后按 idle 档判死", async () => {
    const { sessions, wd } = setup({ tickMs: 20, idleMs: 80 });
    const { s } = mkSession();
    const key = "wd-touch-1";
    sessions.set(key, s);
    wd.watchStart(key);
    for (let i = 0; i < 8; i++) { wd.watchTouch(key); await sleep(30); } // 240ms > 80ms 预算，但持续有进展
    expect(sessions.has(key)).toBe(true); // 拨表续命
    await sleep(300);                     // 停手 → 超档判死
    expect(sessions.has(key)).toBe(false);
  });
  test("B2 语义：tool_execution_end 后切回 idle 档（工具档预算再长也兜得住流式卡死）", async () => {
    const { sessions, wd } = setup({ tickMs: 20, idleMs: 80, toolMs: 60_000 });
    const { s } = mkSession();
    const key = "wd-tool-1";
    sessions.set(key, s);
    wd.watchStart(key);
    wd.watchTouch(key, true); // 工具执行中：60s 档
    await sleep(200);
    expect(sessions.has(key)).toBe(true); // 80ms idle 档不适用（inTool=true）
    wd.watchTouch(key, false);            // 工具结束：切回 idle 档
    await sleep(300);
    expect(sessions.has(key)).toBe(false);
  });
  test("watchTouch 未知 key no-op 不抛", () => {
    const { wd } = setup();
    expect(() => wd.watchTouch("wd-ghost", true)).not.toThrow();
  });
});

describe("watchArm 重武装（v12：复用会话第 2+ 轮每轮获槽后重置）", () => {
  test("已有表 → 重置 last/inTool/accum；没有表 → 补 watchStart", () => {
    const { sessions, wd } = setup();
    const { s } = mkSession();
    const key = "wd-arm-1";
    sessions.set(key, s);
    wd.watchStart(key);
    const w = wd.watchGet(key)!;
    w.accum += 12345; // 模拟已累计的 turn 工时
    wd.watchTouch(key, true);
    wd.watchArm(key);
    expect(wd.watchGet(key)!.accum).toBe(0);
    expect(wd.watchGet(key)!.inTool).toBe(false);
    // watchStop 后 arm 重建（复用会话第 2 轮：watchStart 只在新建会话时跑）
    wd.watchStop(key);
    expect(wd.watchGet(key)).toBeUndefined();
    wd.watchArm(key);
    expect(wd.watchGet(key)).toBeDefined();
    wd.watchStop(key);
  });
});

describe("停止与中断标记", () => {
  test("watchStop 清定时器 → 不再判死", async () => {
    const { sessions, wd } = setup();
    const { s } = mkSession();
    const key = "wd-stop-1";
    sessions.set(key, s);
    wd.watchStart(key);
    wd.watchStop(key);
    expect(wd.watchGet(key)).toBeUndefined();
    await sleep(250);
    expect(sessions.has(key)).toBe(true); // 没被强杀
    wd.watchStop(key); // 幂等
  });
  test("markAborted/isAborted/clearAborted：pi 1.8 中断收尾的本地标记", () => {
    const { wd } = setup();
    expect(wd.isAborted("wd-abort-1")).toBe(false);
    wd.markAborted("wd-abort-1");
    expect(wd.isAborted("wd-abort-1")).toBe(true);
    wd.clearAborted("wd-abort-1"); // settled 到达：标记使命完成
    expect(wd.isAborted("wd-abort-1")).toBe(false);
  });
});

// ===== C2：等待人工输入态（ask_user 挂起期间跳过无进展判死）=====
describe("C2 等待人工输入", () => {
  test("watchWaitEnter 后超预算不强杀；watchWaitExit 后恢复判死", async () => {
    const { sessions, frames, wd } = setup({ toolMs: 80, tickMs: 20 });
    const { s, calls } = mkSession();
    const key = "wd-wait";
    sessions.set(key, s);
    wd.watchStart(key);
    wd.watchTouch(key, true); // 工具档
    wd.watchWaitEnter(key);
    await sleep(200); // 远超 80ms 预算，但处于等待人工输入态 → 不杀
    expect(sessions.has(key)).toBe(true);
    expect(calls.abort).toBe(0);
    wd.watchWaitExit(key);
    await sleep(150); // 退出后恢复预算（水位已在 enter/exit 刷新）→ 无进展 → 判死
    expect(sessions.has(key)).toBe(false);
    expect(calls.abort).toBe(1);
    const types = frames.filter((f) => f.key === key).map((f) => f.type);
    expect(types).toEqual(["error", "done"]);
  });
});
