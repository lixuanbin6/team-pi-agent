// plan-store.test.ts — 计划状态机纯函数（Phase 1 数据层；规格 product/PLAN-CARD-REDESIGN-2026-12-15.md §5.2）
import { describe, expect, test } from "bun:test";
import { newPlan, applyStep, abortPlan, archiveForReplacement, applyParsedText } from "./plan-store";

describe("newPlan", () => {
  test("全 pending、status=active、id 存在", () => {
    const p = newPlan("重做计划卡", ["分析现状", "改样式"], 1000);
    expect(p.status).toBe("active");
    expect(p.steps.map((s) => [s.n, s.status])).toEqual([[1, "pending"], [2, "pending"]]);
    expect(p.id.length).toBeGreaterThan(0);
    expect(p.createdAt).toBe(1000);
    expect(p.updatedAt).toBe(1000);
  });
});

describe("applyStep", () => {
  test("状态流转与 updatedAt 递增", () => {
    const p0 = newPlan("t", ["a", "b"], 1000);
    const p1 = applyStep(p0, 1, "doing", 2000)!;
    expect(p1.steps[0].status).toBe("doing");
    expect(p1.updatedAt).toBe(2000);
    const p2 = applyStep(p1, 1, "done", 3000)!;
    const p3 = applyStep(p2, 2, "done", 4000)!;
    expect(p3.status).toBe("completed"); // 全 done → completed
    expect(applyStep(p0, 9, "done", 5000)).toBeNull(); // 越界 n → null
    const pf = applyStep(p1, 2, "failed", 3500)!;
    expect(pf.status).toBe("failed"); // 任一 failed → failed
  });
});

describe("abortPlan", () => {
  test("active → aborted，步骤状态原样保留（不补勾）", () => {
    const p0 = newPlan("t", ["a", "b"], 1000);
    const p1 = applyStep(p0, 1, "done", 2000)!;
    const p2 = abortPlan(p1, 3000);
    expect(p2.status).toBe("aborted");
    expect(p2.steps.map((s) => s.status)).toEqual(["done", "pending"]);
    expect(p2.updatedAt).toBe(3000);
  });
});

describe("archiveForReplacement", () => {
  test("仅 active → superseded；终态原样", () => {
    expect(archiveForReplacement(newPlan("t", ["a"], 1000), 2000).status).toBe("superseded");
    const done = applyStep(newPlan("t", ["a"], 1000), 1, "done", 1500)!;
    expect(done.status).toBe("completed");
    expect(archiveForReplacement(done, 2000).status).toBe("completed");
  });
});

describe("applyParsedText", () => {
  test("泛化卡忽略 + 显式标记", () => {
    const main = newPlan("主计划", ["a", "b", "c", "d"], 1000);
    // 1 步泛化 done 卡 + 多步 active 主计划 → 忽略（规格修订 2：不再顺带全勾主计划）
    const r1 = applyParsedText(main, { title: "执行计划", steps: [{ text: "执行计划", done: true }] }, 2000)!;
    expect(r1.changed).toBe(false);
    expect(r1.plan.steps.map((s) => s.status)).toEqual(["pending", "pending", "pending", "pending"]);
    // 无主计划时：显式标记生效，未标记的保持 pending（不补勾）
    const r2 = applyParsedText(null, { title: "t", steps: [{ text: "a", done: true }, { text: "b" }] }, 2000)!;
    expect(r2.changed).toBe(true);
    expect(r2.plan.steps.map((s) => s.status)).toEqual(["done", "pending"]);
  });
});
