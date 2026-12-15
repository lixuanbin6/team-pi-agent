// plan-card.test.ts — 计划卡解析/合并/推进（自 core/agent.ts 拆出的 plan-card.ts 针对性单测）
import { describe, expect, test } from "bun:test";
import { parsePlanText, mergePlanK, planToLines, type PlanStepK } from "./plan-card";

describe("parsePlanText", () => {
  test("无 PLAN 头 → null（裸 STEP 行不成卡）", () => {
    expect(parsePlanText("STEP 1 done 建目录")).toBeNull();
    expect(parsePlanText("")).toBeNull();
    expect(parsePlanText(undefined as any)).toBeNull();
  });
  test("PLAN + STEP 全量解析：标题/步骤/序号/done/doing，兼容 markdown 加粗", () => {
    const card = parsePlanText([
      "**PLAN:** 迁移数据库",
      "**STEP 1** done 备份",
      "STEP 2 doing 改表",
      "STEP 3 验证",
    ].join("\n"));
    expect(card).not.toBeNull();
    expect(card!.title).toBe("迁移数据库");
    expect(card!.steps.map((s) => [s.n, s.done, s.doing])).toEqual([[1, true, false], [2, false, true], [3, false, false]]);
    expect(card!.steps.map((s) => s.text)).toEqual(["备份", "改表", "验证"]);
  });
  test("空标题回退「执行计划」；中文冒号兼容", () => {
    expect(parsePlanText("PLAN:\nSTEP 1 x")!.title).toBe("执行计划");
    expect(parsePlanText("PLAN：发布\nSTEP 1 打包")!.title).toBe("发布");
  });
});

describe("mergePlanK", () => {
  const mk = (n: number, done = false, doing = false): PlanStepK[] => Array.from({ length: n }, (_, i) => ({ n: i + 1, text: `s${i + 1}`, done, doing }));
  test("prev 为空 → 采纳 next（不补勾：只认显式标记）", () => {
    const merged = mergePlanK(null, { title: "T", steps: [{ n: 1, text: "a" }, { n: 2, text: "b", doing: true }] });
    expect(merged.steps[0].done).toBeFalsy(); // 序贯补勾已退役（规格修订 3）：未标记即 pending
    expect(merged.steps[1].doing).toBe(true); // 显式 doing 保留
  });
  test("同标题同步数 → 采纳 next 进度", () => {
    const prev = { title: "T", steps: mk(2) };
    const next = { title: "T", steps: [{ n: 1, text: "a", done: true }, { n: 2, text: "b" }] };
    expect(mergePlanK(prev, next).steps[0].done).toBe(true);
  });
  test("泛化 1 步完成卡不覆盖多步主计划 → 主计划全勾", () => {
    const prev = { title: "主计划", steps: mk(3) };
    const next = { title: "收尾", steps: [{ n: 1, text: "done", done: true }] };
    const merged = mergePlanK(prev, next);
    expect(merged.title).toBe("主计划");
    expect(merged.steps.every((s) => s.done)).toBe(true);
  });
  test("多步主计划顶掉 1 步旧卡 → 采纳新计划", () => {
    const prev = { title: "旧", steps: mk(1) };
    const next = { title: "新", steps: mk(3) };
    expect(mergePlanK(prev, next).title).toBe("新");
  });
});

test("planToLines：卡状态回写模型可读的 PLAN/STEP 行", () => {
  const lines = planToLines({ title: "T", steps: [{ n: 1, text: "a", done: true }, { n: 2, text: "b", doing: true }, { n: 3, text: "c" }] });
  expect(lines[0]).toBe("PLAN: T");
  expect(lines[1]).toBe("STEP 1 done a");
  expect(lines[2]).toBe("STEP 2 doing b");
  expect(lines[3]).toBe("STEP 3 c");
});
