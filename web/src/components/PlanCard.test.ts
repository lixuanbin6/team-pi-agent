import { describe, expect, test } from "bun:test";
import {
  extractPlanFromText,
  planCardClass,
  planFromHistory,
  planFromHistoryStream,
  planPhase,
  parsePlanLines,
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
});

// mergePlan/seqAdvance/advancePlan 已随 Phase 1 数据层退役（进度只来自 kernel 结构化上报）——见 web/src/lib/planStore.test.ts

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

describe("PlanCard 视图状态（kernel 结构化 status 模型）", () => {
  test("viewState：pending/doing/done/failed 四态映射", () => {
    const { viewState } = require("./PlanCard");
    expect(viewState({ n: 1, text: "a", status: "pending" })).toBe("todo");
    expect(viewState({ n: 1, text: "a", status: "doing" })).toBe("doing");
    expect(viewState({ n: 1, text: "a", status: "done" })).toBe("done");
    expect(viewState({ n: 1, text: "a", status: "failed" })).toBe("failed");
  });
  test("planPhaseView：failed 不计入 done；全 done 才 allDone", () => {
    const { planPhaseView } = require("./PlanCard");
    const steps = [
      { n: 1, text: "a", status: "done" as const },
      { n: 2, text: "b", status: "failed" as const },
    ];
    const ph = planPhaseView(steps);
    expect(ph.done).toBe(1);
    expect(ph.allDone).toBe(false);
    expect(ph.pct).toBe(50);
  });
  test("planCardClassView：completed → is-done；failed → 非 doing 态", () => {
    const { planCardClassView } = require("./PlanCard");
    const steps = [{ n: 1, text: "a", status: "done" as const }, { n: 2, text: "b", status: "doing" as const }];
    expect(planCardClassView(steps, true, "active")).toContain("is-doing");
    expect(planCardClassView([{ n: 1, text: "a", status: "done" as const }], false, "completed")).toContain("is-done");
    expect(planCardClassView([{ n: 1, text: "a", status: "failed" as const }], false, "failed")).not.toContain("is-doing");
  });
});
