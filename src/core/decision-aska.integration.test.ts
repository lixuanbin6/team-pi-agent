// decision-aska.integration.test.ts — A 期语义集成验收（askUser 无限等待/反向桥/取消反向 resolve/stale 派生）
// 隔离惯例：beforeEach 重指 TEAM_PI_DECISION_DIR 临时目录 + __resetDecisionGateForTest + initDecisionGate；
// 模块无内存状态 → 进程内即等价重启/刷新。取消反向 resolve 走真实路由 handler（cancel 路由内含反向桥）。
import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECISION_DIR } from "./paths";
import { initDecisionGate, __resetDecisionGateForTest } from "./decision-gate";
import { createDecisionRecord, submitAnswers, loadDecisionRecord, serviceNow } from "./decision-store";
import { deriveDecisionState } from "./decision-board";
import { pendingAsks, createAskUserTool, pauseAsksOf, resolveAskByRecordId } from "./ask-gate";
import { withRouteParam, type RouteTable } from "../routes/types";
import { decisionsRoutes } from "../routes/decisions";

beforeEach(() => {
  process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-"));
  __resetDecisionGateForTest();
  initDecisionGate("projA");
});

const question = (overrides: Record<string, unknown> = {}) => createDecisionRecord({
  planVersion: 0,
  workspace: "projA",
  accountId: "da-kernel",
  origin: { task: "ask", session: "s-aska", step: "ask_user" },
  source: "web",
  deadlineAt: serviceNow() + 48 * 3600_000,
  items: [],
  summary: "集成验收提问",
  ...overrides,
} as Parameters<typeof createDecisionRecord>[0]);

const decisionRoutes = decisionsRoutes();
const cancelHandler = (id: string, body: Record<string, unknown>) =>
  decisionRoutes["POST /decisions/:id/cancel"]!(
    withRouteParam(new Request(`http://x/decisions/${id}/cancel`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), "id", id),
  );

describe("A 期语义集成验收（askUser）", () => {
  test("①重启后回答：无挂起 promise，submitAnswers 落盘生效且状态 answered", () => {
    const r = question();
    // 等价"重启后"：无挂起 promise（pendingAsks 无该 recordId 条目），直接经决策 API 回答
    const res = submitAnswers(r.id, "lixuanbin", { answer: "走查补答" });
    expect(res).toEqual({ ok: true });
    const rec = loadDecisionRecord(r.id)!;
    expect(rec.answers?.values).toEqual({ answer: "走查补答" });
    expect(deriveDecisionState(rec, serviceNow())).toBe("answered");
  });

  test("②多卡并存各自作答：同 session 两条 question 记录互不覆盖", () => {
    const a = question({ summary: "卡A" });
    const b = question({ summary: "卡B" });
    expect(submitAnswers(a.id, "u1", { answer: "A 的答案" })).toEqual({ ok: true });
    expect(submitAnswers(b.id, "u1", { answer: "B 的答案" })).toEqual({ ok: true });
    expect(loadDecisionRecord(a.id)!.answers!.values).toEqual({ answer: "A 的答案" });
    expect(loadDecisionRecord(b.id)!.answers!.values).toEqual({ answer: "B 的答案" });
  });

  test("③反向桥：ask_user 挂起 → resolveAskByRecordId → agent 收到 用户回答：B", async () => {
    const tool = createAskUserTool("s-aska");
    const pending = tool.execute("t", { question: "批准状态流转？" });
    const entry = [...pendingAsks.values()].find((x) => x.key === "s-aska");
    expect(entry?.recordId).toMatch(/^dc-\d+$/);
    expect(resolveAskByRecordId(entry!.recordId!, "B")).toBe(true);
    const res = (await pending) as any;
    expect(res.isError).toBe(false);
    expect(res.content[0].text).toBe("用户回答：B");
    // 反向桥只 resolve agent；记录答案仍应由 /ask 或决策 API 落盘（此处未落盘属桥语义）
  });

  test("④暂停：pauseAsksOf → agent 收到暂停提示且决策记录保持待答", async () => {
    const r = question();
    const tool = createAskUserTool("s-pause");
    const pending = tool.execute("t", { question: "q" });
    pauseAsksOf("s-pause", "[会话暂停] 已停止等待");
    const res = (await pending) as any;
    expect(res.isError).toBe(false);
    expect(res.content[0].text).toContain("暂停");
    // 独立创建的记录保持待答（与该挂起 ask 无关）
    const rec = loadDecisionRecord(r.id)!;
    expect(rec.answers).toBeNull();
    expect(deriveDecisionState(rec, serviceNow())).toBe("pending");
  });

  test("⑤stale 派生：过期 question 记录 → expired（前端据此渲染只读）", () => {
    const r = question({ deadlineAt: serviceNow() - 1 });
    expect(deriveDecisionState(loadDecisionRecord(r.id)!, serviceNow())).toBe("expired");
  });

  test("⑥取消反向 resolve：cancelDecision（经真实路由）→ 挂起 promise 收到 用户已取消该提问", async () => {
    const tool = createAskUserTool("s-cancel");
    const pending = tool.execute("t", { question: "会被取消的提问" });
    const entry = [...pendingAsks.values()].find((x) => x.key === "s-cancel");
    const res = await cancelHandler(entry!.recordId!, { by: "lixuanbin" });
    expect(res.status).toBe(200);
    expect((await pending) as any).toMatchObject({ isError: false });
    // agent 收到取消文案而非答案（取消≠回答）
    const rec = loadDecisionRecord(entry!.recordId!)!;
    expect(rec.cancelled?.by).toBe("lixuanbin");
    expect(rec.answers).toBeNull();
  });

  test("⑦首答胜出：决策 API 首答后，反向桥与二次回答均不覆盖", async () => {
    const tool = createAskUserTool("s-first");
    const pending = tool.execute("t", { question: "先答先赢" });
    const entry = [...pendingAsks.values()].find((x) => x.key === "s-first");
    // 首答经决策 API（真实路由含反向桥）：agent promise 被 resolve 且收到首答
    const res1 = await answersHandler(entry!.recordId!, { by: "u1", values: { answer: "首答" } });
    expect(res1.status).toBe(200);
    expect((await pending) as any).toMatchObject({ isError: false });
    expect(loadDecisionRecord(entry!.recordId!)!.answers!.values).toEqual({ answer: "首答" });
    // 二次回答 → 409 不覆盖；反向桥条目已清（首答时 resolve+delete）→ 返回 false，agent 不再被扰动
    const res2 = await answersHandler(entry!.recordId!, { by: "u2", values: { answer: "抢答" } });
    expect(res2.status).toBe(409);
    expect(loadDecisionRecord(entry!.recordId!)!.answers!.values).toEqual({ answer: "首答" });
    expect(resolveAskByRecordId(entry!.recordId!, "二次")).toBe(false);
  });

  const answersHandler = (id: string, body: Record<string, unknown>) =>
    decisionRoutes["POST /decisions/:id/answers"]!(
      withRouteParam(new Request(`http://x/decisions/${id}/answers`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), "id", id),
    );

});
