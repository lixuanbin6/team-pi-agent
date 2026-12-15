// planStore.test.ts — 计划卡唯一数据源（bun:test 纯模块；kernel 结构化 Plan 的前端镜像）
import { describe, expect, test } from "bun:test";
import { switchTo, applyFrame, restoreFromHistory, getSnapshot, subscribe, clearView } from "./planStore";

const mkPlan = (id: string, updatedAt: number, status = "active", steps: [number, string, string][] = [[1, "a", "pending"]]) =>
  ({ id, title: `t-${id}`, status, createdAt: 1, updatedAt, steps: steps.map(([n, text, status]) => ({ n, text, status })) });

describe("planStore", () => {
  test("applyFrame：updatedAt 单调——旧帧丢弃、新帧替换", () => {
    switchTo("k1");
    applyFrame(mkPlan("p", 100) as any);
    applyFrame(mkPlan("p", 50) as any); // 旧帧：丢弃
    expect(getSnapshot().active!.updatedAt).toBe(100);
    applyFrame(mkPlan("p", 200, "completed") as any);
    expect(getSnapshot().active!.updatedAt).toBe(200);
    expect(getSnapshot().active!.status).toBe("completed");
  });

  test("switchTo：换线清空视图", () => {
    switchTo("k2");
    applyFrame(mkPlan("p2", 100) as any);
    expect(getSnapshot().active).not.toBeNull();
    switchTo("k3");
    expect(getSnapshot().active).toBeNull();
    expect(getSnapshot().history).toEqual([]);
    expect(getSnapshot().key).toBe("k3");
  });

  test("restoreFromHistory：plans.active 优先；无 plans 时文本 fallback；有 plans 不再文本解析", () => {
    // plans 优先
    switchTo("k4");
    restoreFromHistory("k4", { plans: { active: mkPlan("pa", 300) as any, history: [mkPlan("pa", 300) as any] }, msgs: [{ who: "assistant", text: "PLAN: 文本卡\nSTEP 1 done x" }] });
    expect(getSnapshot().active!.id).toBe("pa");
    // 无 plans：文本 fallback（旧会话兼容）
    switchTo("k5");
    restoreFromHistory("k5", { msgs: [{ who: "user", text: "开始" }, { who: "assistant", text: "PLAN: 文本卡\nSTEP 1 done x\nSTEP 2 y" }] });
    expect(getSnapshot().active).not.toBeNull();
    expect(getSnapshot().active!.title).toBe("文本卡");
    expect(getSnapshot().active!.steps.map((s) => s.status)).toEqual(["done", "pending"]); // 显式标记，不补勾
    // 有 plans 时即使 msgs 有文本也不解析
    switchTo("k6");
    restoreFromHistory("k6", { plans: { active: mkPlan("pb", 300) as any, history: [] }, msgs: [{ who: "assistant", text: "PLAN: 文本卡\nSTEP 1 done x" }] });
    expect(getSnapshot().active!.id).toBe("pb");
  });

  test("restoreFromHistory：换线守卫——旧线的迟到恢复不覆盖当前线", () => {
    switchTo("k7");
    restoreFromHistory("k8", { plans: { active: mkPlan("p8", 300) as any, history: [] } }); // k8 ≠ 当前 k7
    expect(getSnapshot().active).toBeNull();
  });

  test("跨回合存活：模块不存在 clearTurn/clearOnSend 类 API（API 面断言）", () => {
    const mod = require("./planStore") as Record<string, unknown>;
    for (const k of Object.keys(mod)) expect(k).not.toMatch(/clearTurn|clearOnSend|resetTurn/);
    expect(typeof subscribe).toBe("function");
  });

  test("subscribe：状态变化时通知", () => {
    switchTo("k9");
    let n = 0;
    const off = subscribe(() => { n++; });
    applyFrame(mkPlan("p9", 100) as any);
    off();
    applyFrame(mkPlan("p9", 200) as any);
    expect(n).toBe(1); // 退订后不再通知
  });
});

test("clearView：会话清空语义——强制清空视图（switchTo 同 key 会幂等跳过，这里不行）", () => {
  switchTo("k10");
  applyFrame(mkPlan("p10", 100) as any);
  expect(getSnapshot().active).not.toBeNull();
  clearView();
  expect(getSnapshot().active).toBeNull();
  expect(getSnapshot().history).toEqual([]);
  expect(getSnapshot().key).toBe("k10"); // key 保持，不清线标识
});
