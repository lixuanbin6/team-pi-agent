// decision-phase2.integration.test.ts — 阶段二端到端验收（统一决策阶段二·任务 7）
//
// 六条用例 = 阶段二退出条件（规格通过条件原文：两端同一列表，刷新、重启、两卡并发均不丢，
// 取消不继续）：①两端同一列表（board.listDecisions 与 routes decisions handler 输出一致）；
// ②刷新恢复（回答后重新 listSessionDecisions 状态已答，answers 无副本丢失）；③两卡并发
// 不丢（同 session 两条 question 记录并存，各自提交互不覆盖）；④取消不继续（cancel 后
// submitAnswers cancelled、setApproval false、deriveDecisionState cancelled）；⑤重启不丢
// （重新 initDecisionGate + listDecisions 记录仍在、持锁恢复）；⑥ask_user→记录→/ask 回答
// →列表已答全链路。
//
// 进程内即等价重启/刷新：决策模块无模块级内存状态（decision-gate 持有的锁 token 是运行时
// 身份，豁免并有 __resetDecisionGateForTest 复位），每次操作即读 DECISION_DIR()——重新调
// initDecisionGate/list 系列即等价重启/刷新，与 phase1 集成测试同一哲学。
// 隔离与固定时钟：与 decisions.test.ts / ask-gate.test.ts 同款（beforeEach 重指
// TEAM_PI_DECISION_DIR 临时目录 + 复位写闸 + setClock），写路径走 routes handler 直调
// （决策 API 是唯一网页写入口）与 ask-gate 测试的 agentRoutes 替身口径一致。
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { DECISION_DIR } from "./paths";
import {
  createDecisionRecord,
  loadDecisionRecord,
  submitAnswers,
  setApproval,
  setClock,
  type DecisionRecord,
} from "./decision-store";
import { listDecisions, listSessionDecisions, deriveDecisionState, STATE_LABEL } from "./decision-board";
import { initDecisionGate, gateReady, guardedWrite, __resetDecisionGateForTest } from "./decision-gate";
import { checkActionAllowed } from "./decision-authz";
import { acquireDecisionLock } from "./decision-lock";
import { pendingAsks, createAskUserTool } from "./ask-gate";
import { listeners } from "./bus";
import { decisionsRoutes } from "../routes/decisions";
import { agentRoutes } from "../routes/agent";
import { withRouteParam, type RouteTable } from "../routes/types";

const NOW = 1_752_000_000_000; // 与 decisions.test.ts 同款冻结时钟：过期/期限判定确定

// ---------- SSE 帧捕获（ask-gate.test.ts 同款：module 级 listener，afterAll 退订） ----------
const frames: any[] = [];
const listener = (data: string) => { frames.push(JSON.parse(data.slice("data: ".length))); };
listeners.add(listener);
afterAll(() => {
  listeners.delete(listener);
  __resetDecisionGateForTest(); // 不把已领取的决策写闸泄漏给后续测试文件
  setClock(() => Date.now()); // 不把冻结时钟泄漏给后续测试文件
});

let rt: RouteTable;

beforeEach(() => {
  process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-p2-"));
  __resetDecisionGateForTest();
  setClock(() => NOW);
  rt = decisionsRoutes();
});

// ---------- 记录构造：plan 确认形（带 items）与 question 形（items 空 = ask 卡） ----------
const mkPlanRecord = (over: { session?: string; deadlineAt?: number } = {}): DecisionRecord =>
  createDecisionRecord({
    planVersion: 3,
    workspace: "projA",
    accountId: "da-kernel",
    origin: { task: "plan", session: over.session ?? "conv-1", step: "confirm" },
    source: "web",
    deadlineAt: over.deadlineAt ?? NOW + 60_000,
    items: [{ itemId: "it-1", kind: "write", title: "写入决策文件", payload: {}, status: "pending" }],
  });

// ask_user 桥（任务 5）落盘的 question 形：items 空、summary=问题文本截断、planVersion 0
const mkQuestionRecord = (session: string, question: string, over: { deadlineAt?: number } = {}): DecisionRecord =>
  createDecisionRecord({
    planVersion: 0,
    workspace: "projA",
    accountId: "da-kernel",
    origin: { task: "ask", session, step: "ask_user" },
    source: "web",
    deadlineAt: over.deadlineAt ?? NOW + 48 * 3600_000,
    items: [],
    summary: question.slice(0, 120),
  });

// ---------- routes 直调助手（decisions.test.ts 同款：参数路由经 withRouteParam 注入 id） ----------
const get = (query = "") => rt["GET /decisions"](new Request(`http://x/decisions${query}`));
const byId = (id: string) =>
  rt["GET /decisions/:id"](withRouteParam(new Request(`http://x/decisions/${id}`), "id", id));
const postAnswers = (id: string, body: unknown) =>
  rt["POST /decisions/:id/answers"](
    withRouteParam(
      new Request(`http://x/decisions/${id}/answers`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }),
      "id", id,
    ),
  );
const postCancel = (id: string, body: unknown) =>
  rt["POST /decisions/:id/cancel"](
    withRouteParam(
      new Request(`http://x/decisions/${id}/cancel`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }),
      "id", id,
    ),
  );

describe("阶段二端到端验收（六条通过条件）", () => {
  // ① 两端同一列表：board.listDecisions 与 routes handler 输出一致（同 DECISION_DIR）
  test("①两端同一列表：routes GET /decisions 与 board.listDecisions 同集合同序同状态，?session= 过滤与 listSessionDecisions 一致", async () => {
    const r1 = mkPlanRecord({ session: "conv-1", deadlineAt: NOW + 60_000 });
    const r2 = mkQuestionRecord("conv-2", "用哪个方案？", { deadlineAt: NOW + 30_000 }); // 不同期限：验证排序一致（升序）
    const board = listDecisions();
    const res = await get();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { decisions: Array<{ id: string; state: string; label: string }> };
    // 同集合同序（board 按 deadlineAt 升序，r2 的 30s 在 r1 的 60s 前）
    expect(body.decisions.map((d) => d.id)).toEqual(board.map((d) => d.id));
    expect(body.decisions.map((d) => d.id)).toEqual([r2.id, r1.id]);
    // 逐条状态/标签一致，label 来自 STATE_LABEL（前端不做第二份状态逻辑）
    for (const d of body.decisions) {
      const b = board.find((x) => x.id === d.id)!;
      expect(d.state).toBe(b.state);
      expect(d.state).toBe(deriveDecisionState(loadDecisionRecord(d.id)!, NOW));
      expect(d.label).toBe(STATE_LABEL[b.state]);
    }
    // 会话过滤两端一致
    const sessionRoutes = (await (await get("?session=conv-1")).json()) as { decisions: Array<{ id: string }> };
    expect(sessionRoutes.decisions.map((d) => d.id)).toEqual(listSessionDecisions("conv-1").map((d) => d.id));
    expect(sessionRoutes.decisions.map((d) => d.id)).toEqual([r1.id]);
  });

  // ② 刷新恢复：回答后重新 listSessionDecisions 状态已答，answers 无副本丢失
  test("②刷新恢复：经 API 回答后重新列出状态「已答」，answers 副本逐字段无丢失，详情端点同源", async () => {
    initDecisionGate("projA");
    const r = mkPlanRecord({ session: "conv-refresh" });
    // 决策 API 是唯一网页写入口：走 routes 提交（200）
    const res = await postAnswers(r.id, { by: "user", values: { q1: "方案A" } });
    expect(res.status).toBe(200);
    // "刷新" = 重新列出（无内存状态，即读盘重建）：状态已答、副本无丢失
    const after = listSessionDecisions("conv-refresh");
    expect(after).toHaveLength(1);
    expect(after[0].state).toBe("answered");
    expect(STATE_LABEL[after[0].state]).toBe("已答");
    expect(after[0].answers).toEqual({ by: "user", at: NOW, values: { q1: "方案A" } }); // by/at/values 逐字段
    // 详情端点同源：完整记录 + state，与列表副本一致（无第二份真相）
    const detail = (await (await byId(r.id)).json()) as DecisionRecord & { state: string };
    expect(detail.answers).toEqual(after[0].answers);
    expect(detail.state).toBe("answered");
  });

  // ③ 两卡并发不丢：同 session 两条 question 记录并存，分别提交各自 answers 互不覆盖
  test("③两卡并发不丢：同 session 两张 ask 卡并存，先后各自提交，两卡 answers 各自保留且列表两行", async () => {
    initDecisionGate("projA");
    const cardA = mkQuestionRecord("conv-two", "方案 A 还是 B？");
    const cardB = mkQuestionRecord("conv-two", "部署到测试环境吗？");
    expect(cardA.id).not.toBe(cardB.id);
    // 旧卡先答（审查重点 1：新卡不覆盖旧卡，旧卡仍可先答）
    expect((await postAnswers(cardA.id, { by: "user", values: { answer: "A" } })).status).toBe(200);
    expect((await postAnswers(cardB.id, { by: "user", values: { answer: "部署" } })).status).toBe(200);
    // 落盘互不覆盖：各自 answers 原样保留
    expect(loadDecisionRecord(cardA.id)!.answers!.values).toEqual({ answer: "A" });
    expect(loadDecisionRecord(cardB.id)!.answers!.values).toEqual({ answer: "部署" });
    // 列表两行并存（不互相覆盖），均「已答」，摘要仍能区分两问
    const list = listSessionDecisions("conv-two");
    expect(list).toHaveLength(2);
    expect(list.every((d) => d.state === "answered")).toBe(true);
    expect(list.map((d) => d.summary).sort()).toEqual(["方案 A 还是 B？", "部署到测试环境吗？"].sort());
  });

  // ④ 取消不继续：cancel 后 submitAnswers "cancelled"、setApproval false、deriveDecisionState "cancelled"
  test("④取消不继续：cancel 后答案 423/cancelled、新签发 false、十态「撤销」，批准残留也不放行动作", async () => {
    initDecisionGate("projA");
    const r = mkPlanRecord({ session: "conv-cancel" });
    // 预置批准残留（store 层 setApproval 无名单校验，构造"已批准后被取消"形态）
    expect(setApproval(r.id, { by: "tester", at: NOW, itemIds: ["it-1"], expiresAt: NOW + 60_000 })).toBe(true);
    // 经 API 取消（200）
    expect((await postCancel(r.id, { by: "user", reason: "不需要了" })).status).toBe(200);
    const cancelled = loadDecisionRecord(r.id)!;
    expect(cancelled.cancelled).toEqual({ by: "user", at: NOW, reason: "不需要了" });
    // 取消后不再接受新答案：store 层 reason cancelled；API 层映射 423
    expect(submitAnswers(r.id, "user", { q1: "迟到" })).toEqual({ ok: false, reason: "cancelled" });
    expect((await postAnswers(r.id, { by: "user", values: { q1: "迟到" } })).status).toBe(423);
    // 取消后不再接受新签发：setApproval false 不落盘；盘上批准保留原样（已成功项不回退，仅供审计）
    expect(setApproval(r.id, { by: "tester", at: NOW, itemIds: ["it-1"], expiresAt: NOW + 60_000 })).toBe(false);
    expect(loadDecisionRecord(r.id)!.approval).toEqual({ by: "tester", at: NOW, itemIds: ["it-1"], expiresAt: NOW + 60_000 });
    // 十态：撤销最高优先（压过批准残留与答案），标签「撤销」
    expect(deriveDecisionState(loadDecisionRecord(r.id)!, NOW)).toBe("cancelled");
    expect(STATE_LABEL.cancelled).toBe("撤销");
    // 动作放行路径同样拒绝（批准残留也不放行，checkActionAllowed 第 0 条）
    expect(checkActionAllowed(loadDecisionRecord(r.id)!, "it-1", { kind: "write" })).toEqual({ allowed: false, reason: "cancelled" });
    // 幂等：二次取消 true，保留首次取消元数据
    expect((await postCancel(r.id, { by: "user", reason: "again" })).status).toBe(200);
    expect(loadDecisionRecord(r.id)!.cancelled!.reason).toBe("不需要了");
  });

  // ⑤ 重启不丢：重新 initDecisionGate + listDecisions 记录仍在、持锁恢复
  test("⑤重启不丢：死 pid 遗留锁被新服务领取，记录/状态原样在盘，写路径恢复且互斥仍成立", async () => {
    // 第一次"进程"：领锁、建两条记录、答掉一条
    initDecisionGate("projA");
    const answered = mkPlanRecord({ session: "conv-restart", deadlineAt: NOW + 30_000 });
    const untouched = mkQuestionRecord("conv-restart", "重启后还在吗？");
    expect((await postAnswers(answered.id, { by: "user", values: { q1: "在" } })).status).toBe(200);
    // 模拟该进程死亡：锁文件遗留（同 host、pid 已死——decision-lock.test.ts 同款 99999999 惯例）
    mkdirSync(join(DECISION_DIR(), "locks"), { recursive: true });
    writeFileSync(
      join(DECISION_DIR(), "locks", "projA.lock"),
      JSON.stringify({ host: hostname(), pid: 99999999, token: "t-old", holder: "old-kernel", at: NOW }),
    );
    // 新"进程"：内存无 token（运行时身份不跨进程），启动领取遗留锁（重启恢复）
    __resetDecisionGateForTest();
    expect(gateReady()).toBe(false);
    expect(initDecisionGate("projA")).toEqual({ ok: true }); // 死 pid 遗留锁可领取
    expect(gateReady()).toBe(true);
    // 记录不丢：列表重建与重启前一致，状态不回退不漂移
    const list = listSessionDecisions("conv-restart");
    expect(list.map((d) => d.id).sort()).toEqual([answered.id, untouched.id].sort());
    expect(list.find((d) => d.id === answered.id)!.state).toBe("answered");
    expect(list.find((d) => d.id === untouched.id)!.state).toBe("pending");
    expect(loadDecisionRecord(answered.id)!.answers!.values).toEqual({ q1: "在" });
    // 写路径恢复：新 token 下 guardedWrite 真实可写（经 API 提交另一条）
    expect((await postAnswers(untouched.id, { by: "user", values: { answer: "还在" } })).status).toBe(200);
    expect(loadDecisionRecord(untouched.id)!.answers!.values).toEqual({ answer: "还在" });
    // 持锁恢复后互斥仍成立：第二个服务不能领取
    expect(acquireDecisionLock("projA").ok).toBe(false);
  });

  // ⑥ ask_user→记录→/ask 回答→列表已答全链路
  test("⑥全链路：ask_user 落盘 question 记录 → /ask 提交落盘并唤醒 → 会话列表「已答」+ SSE 增量", async () => {
    initDecisionGate("proj-ask");
    const tool = createAskUserTool("TKT-7:developer");
    frames.length = 0;
    const pending = tool.execute("call-e2e", { question: "确认发布到生产？", options: ["发布", "再等等"] }) as Promise<any>;
    await Promise.resolve(); // 让 execute 内同步段先跑完（建记录 + pendingAsks.set + emit）
    // ask 帧带 recordId（老前端忽略未知字段，向后兼容）；盘上出现 question 记录
    const askFrame = frames.find((f) => f.type === "ask" && f.event === "new");
    expect(askFrame).toBeDefined();
    expect(askFrame.recordId).toMatch(/^dc-\d+$/);
    const rec = loadDecisionRecord(askFrame.recordId)!;
    expect(rec.origin).toEqual({ task: "ask", session: "TKT-7:developer", step: "ask_user" });
    expect(rec.items).toEqual([]);
    // 提问即刻在会话列表可见（保存先于展示）：待答
    const before = listSessionDecisions("TKT-7:developer");
    expect(before.map((d) => d.id)).toEqual([askFrame.recordId]);
    expect(before[0].state).toBe("pending");
    expect(before[0].summary).toBe("确认发布到生产？");
    // POST /ask 回答（routes/agent.ts 桥：先落盘再 resolve；ask-gate.test.ts 同款替身口径）
    frames.length = 0;
    const askRt = agentRoutes({ ag: { pendingAsks } as any });
    const res = await askRt["POST /ask"](
      new Request("http://kernel.test/ask", { method: "POST", body: JSON.stringify({ id: askFrame.id, answer: "发布" }) }),
    );
    expect(res.status).toBe(200);
    // 记录已答；agent 契约不变
    expect(loadDecisionRecord(askFrame.recordId)!.answers!.values).toEqual({ answer: "发布" });
    expect((await pending).content[0].text).toContain("用户回答：发布");
    // 刷新视角：重新列出状态「已答」，摘要/期限仍在（列表可重建）
    const after = listSessionDecisions("TKT-7:developer");
    expect(after).toHaveLength(1);
    expect(after[0].state).toBe("answered");
    expect(STATE_LABEL[after[0].state]).toBe("已答");
    expect(after[0].answers!.values).toEqual({ answer: "发布" });
    // SSE 增量：pi:decision 帧驱动前端列表实时转「已答」（与 GET /decisions 同一状态真相）
    expect(frames.find((f) => f.type === "pi:decision")).toEqual({ type: "pi:decision", id: askFrame.recordId, state: "answered" });
  });

  // 兜底：guard 未就绪时写 API 503 不装成功（写入口约束的集成面确认；读不受限）
  test("⑦增补：写闸未就绪时 POST answers 503、GET 列表照常（读不受限）", async () => {
    const r = mkPlanRecord();
    expect(gateReady()).toBe(false);
    expect((await postAnswers(r.id, { by: "user", values: { q1: "x" } })).status).toBe(503);
    expect((await (await get()).json() as any).decisions.length).toBe(1); // 读不受限
    expect(loadDecisionRecord(r.id)!.answers).toBeNull(); // 未落盘（不装成功）
  });
});
