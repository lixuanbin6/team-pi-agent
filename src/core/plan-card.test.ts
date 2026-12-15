// plan-card.test.ts — 计划卡正文解析单测（合并/推进已迁 plan-store.ts，见 plan-store.test.ts）
import { describe, expect, test } from "bun:test";
import { parsePlanText, planToLines } from "./plan-card";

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


test("planToLines：卡状态回写模型可读的 PLAN/STEP 行", () => {
  const lines = planToLines({ title: "T", steps: [{ n: 1, text: "a", done: true }, { n: 2, text: "b", doing: true }, { n: 3, text: "c" }] });
  expect(lines[0]).toBe("PLAN: T");
  expect(lines[1]).toBe("STEP 1 done a");
  expect(lines[2]).toBe("STEP 2 doing b");
  expect(lines[3]).toBe("STEP 3 c");
});
