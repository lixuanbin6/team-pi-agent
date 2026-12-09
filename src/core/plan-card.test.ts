// plan-card.test.ts — 计划卡解析/合并/推进（自 core/agent.ts 拆出的 plan-card.ts 针对性单测）
import { describe, expect, test } from "bun:test";
import { parsePlanText, mergePlanK, seqAdvanceK, advancePlanK, planToLines, lastPlanOf, type PlanStepK } from "./plan-card";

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
  test("prev 为空 → 采纳 next（序贯补勾）", () => {
    const merged = mergePlanK(null, { title: "T", steps: [{ n: 1, text: "a" }, { n: 2, text: "b", doing: true }] });
    expect(merged.steps[0].done).toBe(true); // 序贯：进入第 2 步，第 1 步视为完成
    expect(merged.steps[1].done).toBeFalsy(); // 原对象无 done 字段 → undefined（保真：不做字段补齐）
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

describe("seqAdvanceK / advancePlanK", () => {
  test("seqAdvance：进入第 2 步 doing，第 1 步自动勾完", () => {
    const out = seqAdvanceK([{ n: 1, text: "a" }, { n: 2, text: "b", doing: true }] as PlanStepK[]);
    expect(out[0].done).toBe(true);
    expect(out[0].doing).toBe(false);
    expect(out[1].done).toBeFalsy(); // 未动的步骤保留原形态（无 done 字段即 undefined）
  });
  test("advancePlan：裸 STEP 行标 done/doing 也认（模型不重发 PLAN 头也能走）", () => {
    const prev = { title: "T", steps: [{ n: 1, text: "a" }, { n: 2, text: "b" }] };
    const out = advancePlanK(prev, "STEP 2 doing 开写\n第一步已完成");
    expect(out!.steps[1].doing).toBe(true);
    expect(out!.steps[0].done).toBe(true); // 序贯补勾
  });
  test("advancePlan：正文命中步骤关键词 → 该步 doing", () => {
    const prev = { title: "T", steps: [{ n: 1, text: "实施改动" }, { n: 2, text: "回归验证" }] };
    const out = advancePlanK(prev, "现在开始实施改动，改完跑回归。");
    expect(out!.steps[0].doing).toBe(true);
  });
  test("advancePlan：无变化返回原对象；prev 空/正文空直通", () => {
    const prev = { title: "T", steps: [{ n: 1, text: "a" }] };
    expect(advancePlanK(prev, "今天天气不错")).toBe(prev);
    expect(advancePlanK(null, "STEP 1 done")).toBeNull();
    expect(advancePlanK(prev, "  ")).toBe(prev);
  });
});

test("planToLines：卡状态回写模型可读的 PLAN/STEP 行", () => {
  const lines = planToLines({ title: "T", steps: [{ n: 1, text: "a", done: true }, { n: 2, text: "b", doing: true }, { n: 3, text: "c" }] });
  expect(lines[0]).toBe("PLAN: T");
  expect(lines[1]).toBe("STEP 1 done a");
  expect(lines[2]).toBe("STEP 2 doing b");
  expect(lines[3]).toBe("STEP 3 c");
});

test("lastPlanOf：会话级卡状态 Map（新回合由调用方 delete）", () => {
  const key = `pc-test-${Math.random().toString(36).slice(2, 8)}`;
  lastPlanOf.set(key, { title: "T", steps: [{ n: 1, text: "a" }] });
  expect(lastPlanOf.get(key)!.title).toBe("T");
  lastPlanOf.delete(key);
  expect(lastPlanOf.has(key)).toBe(false);
});
