import { describe, expect, test } from "bun:test";
import {
  advancePlan,
  extractPlanFromText,
  mergePlan,
  planCardClass,
  planFromHistory,
  planFromHistoryStream,
  planPhase,
  parsePlanLines,
  seqAdvance,
  type PlanStep,
} from "./PlanCard";

describe("PlanCard 解析", () => {
  test("兼容 **加粗** / 中文冒号 / STEP n done|doing", () => {
    const p = extractPlanFromText(
      [
        "**PLAN:** 队列修复",
        "**STEP 1** done 后端去截断",
        "STEP 2 doing 前端展开",
        "STEP 3 独立分支测试",
      ].join("\n"),
    );
    expect(p).not.toBeNull();
    expect(p!.title).toBe("队列修复");
    expect(p!.steps).toHaveLength(3);
    expect(p!.steps[0]).toMatchObject({ n: 1, done: true, doing: false });
    expect(p!.steps[1]).toMatchObject({ n: 2, done: false, doing: true });
    expect(p!.steps[2]).toMatchObject({ n: 3, done: false, doing: false });
  });

  test("无 PLAN 行返回 null", () => {
    expect(extractPlanFromText("普通回复\nSTEP 1 不算")).toBeNull();
  });

  test("planPhase：全 done → done 100%；部分 doing → doing", () => {
    const all: PlanStep[] = [
      { n: 1, text: "a", done: true },
      { n: 2, text: "b", done: true },
    ];
    const doing: PlanStep[] = [
      { n: 1, text: "a", done: true },
      { n: 2, text: "b", doing: true },
    ];
    const pending: PlanStep[] = [{ n: 1, text: "a" }];
    expect(planPhase(all)).toMatchObject({ key: "done", pct: 100, allDone: true });
    expect(planPhase(doing)).toMatchObject({ key: "doing", pct: 50 });
    expect(planPhase(pending)).toMatchObject({ key: "pending", pct: 0 });
    expect(planCardClass(all, false)).toContain("is-done");
    expect(planCardClass(doing, true)).toContain("is-doing");
  });

  test("mergePlan：泛化 1 步完成卡不覆盖多步主计划，而是全勾", () => {
    const main = { title: "主计划", steps: [{ n: 1, text: "a" }, { n: 2, text: "b" }] };
    const generic = { title: "执行计划", steps: [{ n: 1, text: "收尾", done: true }] };
    const merged = mergePlan(main, generic);
    expect(merged.title).toBe("主计划");
    expect(merged.steps.every((s) => s.done)).toBe(true);
  });

  test("mergePlan：同标题同步数直接用新进度", () => {
    const prev = { title: "T", steps: [{ n: 1, text: "a" }] };
    const next = { title: "T", steps: [{ n: 1, text: "a", done: true }] };
    expect(mergePlan(prev, next).steps[0].done).toBe(true);
  });

  test("seqAdvance：进入第 2 步 doing，第 1 步自动勾完", () => {
    const steps: PlanStep[] = [
      { n: 1, text: "调研", doing: true },
      { n: 2, text: "实施", doing: true },
      { n: 3, text: "提交" },
    ];
    const out = seqAdvance(steps);
    expect(out[0].done).toBe(true);
    expect(out[0].doing).toBe(false);
    expect(out[1].doing).toBe(true);
    expect(out[2].done).toBeFalsy();
  });

  test("advancePlan：正文命中步骤关键词 → 该步 doing，前面勾完", () => {
    const prev = {
      title: "detail.customer",
      steps: [
        { n: 1, text: "调研现状（DetailVo.customer 类型）", doing: true },
        { n: 2, text: "实施改动" },
        { n: 3, text: "单测 + 回归 + 提交" },
      ] as PlanStep[],
    };
    const out = advancePlan(prev, "依赖齐备。实施改动（Row +birthType/age、SQL 加列）：");
    expect(out).not.toBeNull();
    expect(out!.steps[0].done).toBe(true);
    expect(out!.steps[1].doing).toBe(true);
    expect(out!.steps[1].done).toBeFalsy();
    expect(out!.steps[2].doing).toBeFalsy();
  });

  test("advancePlan：裸 STEP n done/doing 也认", () => {
    const prev = {
      title: "T",
      steps: [
        { n: 1, text: "a", doing: true },
        { n: 2, text: "b" },
      ] as PlanStep[],
    };
    const out = advancePlan(prev, "STEP 1 done\nSTEP 2 doing");
    expect(out!.steps[0].done).toBe(true);
    expect(out!.steps[1].doing).toBe(true);
  });

  test("advancePlan：PLAN 声明正文不参与关键词（不会跳到最后一步）", () => {
    const prev = {
      title: "T",
      steps: [
        { n: 1, text: "调研", doing: true },
        { n: 2, text: "实施" },
      ] as PlanStep[],
    };
    const decl = "PLAN: T\nSTEP 1 doing 调研\nSTEP 2 实施";
    expect(advancePlan(prev, decl)).toBe(prev);
  });

  test("advancePlan：无变化返回原对象", () => {
    const prev = { title: "T", steps: [{ n: 1, text: "a", doing: true }] as PlanStep[] };
    expect(advancePlan(prev, "聊点别的完全不相关")).toBe(prev);
  });
});

describe("PlanCard 恢复", () => {
  test("planFromHistory 只看当前回合：最后一条 user 之后的计划才上卡", () => {
    const msgs = [
      { who: "你", text: "第一个任务" },
      { who: "assistant", text: "PLAN: 旧计划\nSTEP 1 done a\nSTEP 2 done b" },
      { who: "你", text: "换个新话题" },
      { who: "assistant", text: "这回合没有 PLAN，只有正文" },
    ];
    expect(planFromHistory(msgs)).toBeNull();
  });

  test("planFromHistory 当前回合有多步计划时取它", () => {
    const msgs = [
      { who: "你", text: "第一个任务" },
      { who: "assistant", text: "PLAN: 旧计划\nSTEP 1 a\nSTEP 2 b" },
      { who: "你", text: "新任务" },
      { who: "assistant", text: "PLAN: 新计划\nSTEP 1 doing x\nSTEP 2 y" },
    ];
    const p = planFromHistory(msgs);
    expect(p!.title).toBe("新计划");
    expect(p!.steps).toHaveLength(2);
  });

  test("planFromHistory 取最后一条多步计划", () => {
    const msgs = [
      { who: "你", text: "开始" },
      { who: "assistant", text: "PLAN: 任务\nSTEP 1 前端\nSTEP 2 后端" },
      { who: "assistant", text: "中间输出" },
      { who: "assistant", text: "PLAN: 执行计划\nSTEP 1 done 收尾" },
    ];
    const p = planFromHistory(msgs);
    expect(p!.title).toBe("任务");
    expect(p!.steps).toHaveLength(2);
  });

  test("planFromHistoryStream：历史没有 PLAN 时从 streaming 正文抽", () => {
    const msgs = [{ who: "你", text: "干活" }];
    const streaming = "思考中…\nPLAN: 流式计划\nSTEP 1 done 探查\nSTEP 2 doing 实现";
    const p = planFromHistoryStream(msgs, streaming);
    expect(p).not.toBeNull();
    expect(p!.title).toBe("流式计划");
    expect(p!.steps).toHaveLength(2);
    expect(p!.steps[0].done).toBe(true);
  });

  test("planFromHistoryStream：历史优先，streaming 不覆盖", () => {
    const msgs = [
      { who: "你", text: "开始" },
      { who: "assistant", text: "PLAN: 历史计划\nSTEP 1 a\nSTEP 2 b" },
    ];
    const p = planFromHistoryStream(msgs, "PLAN: 流式\nSTEP 1 x");
    expect(p!.title).toBe("历史计划");
    expect(p!.steps).toHaveLength(2);
  });

  test("parsePlanLines 空 STEP 返回空数组", () => {
    expect(parsePlanLines(["PLAN: 只有标题"]).steps).toHaveLength(0);
  });

  test("planPhase / PlanDock 完成态 100%", () => {
    const all: PlanStep[] = [
      { n: 1, text: "a", done: true },
      { n: 2, text: "b", done: true },
    ];
    expect(planPhase(all).pct).toBe(100);
    expect(planCardClass(all, false)).toContain("is-done");
  });
});
