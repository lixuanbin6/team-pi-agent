// decisions.test.ts — 决策 REST API + SSE 事件（统一决策阶段二·任务 4）
//
// 七条断言逐字覆盖计划任务 4 步骤 1：①GET /decisions 返回 board 列表且带 label；
// ②GET /decisions/:id 对半截记录 404；③POST answers 成功映射 200、二次异值 409、过期 410、
// 缺失 404、cancelled 423；④POST answers 时 gateReady()===false → 503；⑤POST cancel 映射
// 200/404；⑥每次写后 bus 出现 pi:decision 事件（订阅断言）；⑦落盘抛错（records 目录只读）
// → 500 且返回体 error、不装成功。
//
// 隔离：beforeEach 重指 TEAM_PI_DECISION_DIR 临时目录 + 复位决策写闸（gate 不 init 即
// gateReady false）+ 固定服务时钟（过期用例确定性；决策系列测试既有先例，消费方均相对取时）。
// 模式：既有路由测试同款——直接调 handler（参数路由经 withRouteParam 注入 id）；
// bus 断言经 core/bus subscribe 收帧。
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { DECISION_DIR } from "../core/paths";
import {
  createDecisionRecord,
  cancelDecision,
  loadDecisionRecord,
  setClock,
  setItemStatus,
  serviceNow,
  type DecisionItem,
  type DecisionRecord,
} from "../core/decision-store";
import { STATE_LABEL, type DecisionState } from "../core/decision-board";
import { initDecisionGate, gateReady, __resetDecisionGateForTest } from "../core/decision-gate";
import { subscribe } from "../core/bus";
import { approveItems } from "../core/decision-authz";
import { setApproveAllowlist, canApprove, getApproveAllowlist } from "../core/decision-accounts";
import { __setBatchClientFactoryForTest } from "../core/yunxiao-exec";
import type { McpCallResult } from "../core/yunxiao-mcp-client";
import { readAudit } from "../core/audit";
import { decisionsRoutes } from "./decisions";
import { adminRoutes, type AdminDeps } from "./admin";
import { withRouteParam, type RouteTable } from "./types";

const NOW = Date.now(); // 模块求值时冻结：测试期间时钟恒定，过期/未过期判定确定

let rt: RouteTable;

beforeEach(() => {
  process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-route-"));
  __resetDecisionGateForTest();
  setClock(() => NOW);
  rt = decisionsRoutes();
});

// ---------- 调用助手：直接调 handler，参数路由经 withRouteParam ----------
const get = (query = "") => rt["GET /decisions"](new Request(`http://x/decisions${query}`));
const byId = (id: string) =>
  rt["GET /decisions/:id"](withRouteParam(new Request(`http://x/decisions/${id}`), "id", id));
const postAnswers = (id: string, body: unknown) =>
  rt["POST /decisions/:id/answers"](
    withRouteParam(
      new Request(`http://x/decisions/${id}/answers`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      "id",
      id,
    ),
  );
const postCancel = (id: string, body: unknown) =>
  rt["POST /decisions/:id/cancel"](
    withRouteParam(
      new Request(`http://x/decisions/${id}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      "id",
      id,
    ),
  );

const mkRecord = (over: { session?: string; deadlineAt?: number } = {}): DecisionRecord =>
  createDecisionRecord({
    planVersion: 3,
    workspace: "projA",
    accountId: "da-kernel",
    origin: { task: "plan", session: over.session ?? "conv-1", step: "confirm" },
    source: "web",
    deadlineAt: over.deadlineAt ?? NOW + 60_000,
    items: [{ itemId: "it-1", kind: "write", title: "写入决策文件", payload: {}, status: "pending" }],
  });

/** bus 订阅收帧：解析 `data: {...}` 为对象，返回帧数组与退订函数 */
const collectFrames = () => {
  const frames: Array<Record<string, unknown>> = [];
  const unsub = subscribe((frame) => frames.push(JSON.parse(frame.replace(/^data: /, "").trim())));
  return { frames, unsub };
};

describe("决策 REST API（routes/decisions）", () => {
  test("①GET /decisions 返回 board 列表且带 label；?session= 过滤", async () => {
    const a = mkRecord({ session: "conv-1" });
    const b = mkRecord({ session: "conv-2" });
    const res = await get();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { decisions: Array<Record<string, any>> };
    expect(body.decisions.map((d) => d.id).sort()).toEqual([a.id, b.id].sort());
    for (const d of body.decisions) {
      expect(d.state).toBe("pending");
      expect(d.label).toBe(STATE_LABEL[d.state as DecisionState]);
      expect(d.label).toBe("待答");
      expect(d.deadlineAt).toBe(NOW + 60_000);
      expect(d.planVersion).toBe(3);
      expect(d.workspace).toBe("projA");
      expect(d.origin).toEqual({ task: "plan", session: d.origin.session, step: "confirm" });
      expect(typeof d.summary).toBe("string");
      expect(d.summary).toContain("写入决策文件"); // items title 派生摘要
    }
    // ?session= 只留该会话的记录
    const filtered = (await (await get("?session=conv-2")).json()) as { decisions: Array<{ id: string }> };
    expect(filtered.decisions.map((d) => d.id)).toEqual([b.id]);
  });

  test("②GET /decisions/:id 半截/缺失 404；完好记录回完整记录+state", async () => {
    const rec = mkRecord();
    mkdirSync(join(DECISION_DIR(), "records"), { recursive: true });
    // 半截 JSON（文件名格式合法，id 格式闸放行后才论内容）：宁空勿崩 → 404
    writeFileSync(join(DECISION_DIR(), "records", "dc-9998.json"), `{"id":"dc-9998","ans`);
    expect((await byId("dc-9998")).status).toBe(404);
    expect((await byId("dc-999")).status).toBe(404); // 缺失（格式合法，无记录）
    const res = await byId(rec.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.id).toBe(rec.id);
    expect(body.state).toBe("pending");
    expect(body.items).toEqual(rec.items); // 完整记录（非投影）
    expect(body.answers).toBeNull();
    expect(body.origin).toEqual(rec.origin);
  });

  test("③POST answers 1:1 映射：200/409/410/404/423", async () => {
    initDecisionGate("projA");
    const rec = mkRecord();
    const ok = await postAnswers(rec.id, { by: "user", values: { q: "A" } });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).ok).toBe(true);
    expect(loadDecisionRecord(rec.id)?.answers?.values).toEqual({ q: "A" }); // 真落盘
    // 二次异值 → 409（冲突显示已处理）
    expect((await postAnswers(rec.id, { by: "user", values: { q: "B" } })).status).toBe(409);
    // 过期 → 410
    const old = mkRecord({ deadlineAt: NOW - 1 });
    expect((await postAnswers(old.id, { by: "user", values: { q: "A" } })).status).toBe(410);
    // 缺失 → 404
    expect((await postAnswers("dc-999", { by: "user", values: { q: "A" } })).status).toBe(404);
    // cancelled → 423（取消判定先于 expired：用已过期记录验证不被期限掩盖）
    const c = mkRecord({ deadlineAt: NOW - 1 });
    cancelDecision(c.id, "user", "no-longer-needed");
    expect((await postAnswers(c.id, { by: "user", values: { q: "A" } })).status).toBe(423);
  });

  test("④gateReady()===false → 写 API 一律 503（读不受限、不装成功）", async () => {
    const rec = mkRecord();
    expect(gateReady()).toBe(false); // beforeEach 复位后未 init
    const ans = await postAnswers(rec.id, { by: "user", values: { q: "A" } });
    expect(ans.status).toBe(503);
    const can = await postCancel(rec.id, { by: "user" });
    expect(can.status).toBe(503);
    // 读不受限
    expect((await get()).status).toBe(200);
    expect((await byId(rec.id)).status).toBe(200);
    // 不装成功：盘上无答案
    expect(loadDecisionRecord(rec.id)?.answers).toBeNull();
  });

  test("⑤POST cancel 映射 200/404", async () => {
    initDecisionGate("projA");
    const rec = mkRecord();
    const ok = await postCancel(rec.id, { by: "user", reason: "不要了" });
    expect(ok.status).toBe(200);
    expect(loadDecisionRecord(rec.id)?.cancelled?.reason).toBe("不要了"); // 真落盘
    // 幂等再取消仍 200
    expect((await postCancel(rec.id, { by: "user" })).status).toBe(200);
    expect((await postCancel("dc-999", { by: "user" })).status).toBe(404);
  });

  test("⑥每次成功写后 bus 出现 pi:decision 事件（id+state）；冲突不发事件", async () => {
    initDecisionGate("projA");
    const { frames, unsub } = collectFrames();
    try {
      const rec = mkRecord();
      await postAnswers(rec.id, { by: "user", values: { q: "A" } });
      await postCancel(rec.id, { by: "user", reason: "r" });
      const evts = frames.filter((f) => f.type === "pi:decision");
      expect(evts).toEqual([
        { type: "pi:decision", id: rec.id, state: "answered" },
        { type: "pi:decision", id: rec.id, state: "cancelled" },
      ]);
      // 409 冲突不是变更：不产生新事件
      expect((await postAnswers(rec.id, { by: "user", values: { q: "Z" } })).status).toBe(409);
      expect(frames.filter((f) => f.type === "pi:decision").length).toBe(2);
    } finally {
      unsub();
    }
  });

  // root 环境权限注入失效（chmod 不阻写）：skipIf 跳过，防假红（修复循环第 1 轮·连带③）
  test.skipIf(process.getuid?.() === 0)("⑦落盘抛错（records 目录只读）→ 500 且返回体 error、不装成功", async () => {
    initDecisionGate("projA");
    const rec = mkRecord();
    const recordsDir = join(DECISION_DIR(), "records");
    chmodSync(recordsDir, 0o555); // 只读：atomicWriteJson 的 tmp 写入即抛（EACCES）
    try {
      const res = await postAnswers(rec.id, { by: "user", values: { q: "A" } });
      expect(res.status).toBe(500);
      const body = (await res.json()) as { ok?: boolean; error?: string };
      expect(body.ok).toBe(false);
      expect(typeof body.error).toBe("string");
      expect(body.error!.length).toBeGreaterThan(0);
      // 不装成功：记录未被改（answers 仍 null）
      expect(loadDecisionRecord(rec.id)?.answers).toBeNull();
    } finally {
      chmodSync(recordsDir, 0o755); // 还原权限，保临时目录可清理
    }
  });

  test("⑧🔴 穿越拒绝：解码后 id 非 dc-N 格式一律 400（读/答/取消三路同闸）", async () => {
    initDecisionGate("projA"); // 闸就绪：让 id 校验真正被执行到（gate false 时写路一律 503，是④的领地）
    mkdirSync(join(DECISION_DIR(), "records"), { recursive: true });
    // records 外的可读 JSON：含字符串 id 即可被读原语捞回（审查复现场景）
    writeFileSync(join(DECISION_DIR(), "secret.json"), JSON.stringify({ id: "dc-evil", note: "越界内容" }));
    // 解码后形态（kernel decodeURIComponent 之后 handler 实收的就是它）：RED 时这里曾是 200（读越界成功）
    expect((await byId("../secret")).status).toBe(400);
    // 编码形态（%2F 可穿透 kernel 的 [^/]+）：同样 400，不落到 store
    expect((await byId("..%2Fsecret")).status).toBe(400);
    expect((await byId("..%2F..%2Fid-seq")).status).toBe(400); // 审查点名的形态
    // POST 同路：写原语覆盖越界 JSON；RED 时曾是 200
    expect((await postAnswers("../secret", { by: "user", values: { q: "A" } })).status).toBe(400);
    expect((await postCancel("../secret", { by: "user" })).status).toBe(400);
    // 非法 id 未触达 store：越界文件原封不动
    expect(JSON.parse(readFileSync(join(DECISION_DIR(), "secret.json"), "utf8")).note).toBe("越界内容");
  });

  test("⑧b 同值重投：返回 200 且仍发 pi:decision（幂等消费裁定钉住）", async () => {
    initDecisionGate("projA");
    const rec = mkRecord();
    await postAnswers(rec.id, { by: "user", values: { q: "A" } });
    const { frames, unsub } = collectFrames();
    try {
      const res = await postAnswers(rec.id, { by: "user", values: { q: "A" } }); // 同值重投：store 去重不落盘
      expect(res.status).toBe(200);
      // 🟡 裁定：仍 emit（store 接口无法区分写入/去重，路由层不造第二份判定；前端幂等消费）
      expect(frames.filter((f) => f.type === "pi:decision")).toEqual([
        { type: "pi:decision", id: rec.id, state: "answered" },
      ]);
    } finally {
      unsub();
    }
  });
});

// ========== 阶段三·任务 2：approve/run 路由与批准即执行（增补） ==========
//
// 断言覆盖计划任务 2 步骤 1：approve 成功（种子存活账号+名单）→ 200 {approved:true,run:"started"}
// 且 approval 落盘、执行器已异步触发（pending→done+externalRef，waitFor 不阻塞 HTTP）；
// 名单默认空/名单外/幽灵 itemIds → 403 不落盘；cancelled → 423；itemIds 缺省=全部 pending 项、
// 显式子集只批子集、全终态重批不二次发起（run:"skipped"）；run：无 approval 423、cancelled 423、
// 批准过期 423、在跑 409、无剩余 409、可跑 200 {run:"started"}；gate 未就绪 approve/run 一律 503；
// admin allowlist GET/POST 往返 + 审计一条 + 非法 body 400。
// 假桩：__setBatchClientFactoryForTest 注入进程内假客户端（yunxiao-exec.test.ts 同款惯例），
// 不连外网；afterEach 复位工厂防注入泄漏到其他用例。
const postApprove = (id: string, body: unknown) =>
  rt["POST /decisions/:id/approve"](
    withRouteParam(
      new Request(`http://x/decisions/${id}/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      "id",
      id,
    ),
  );
const postRun = (id: string) =>
  rt["POST /decisions/:id/run"](
    withRouteParam(new Request(`http://x/decisions/${id}/run`, { method: "POST" }), "id", id),
  );

/** 种子存活账号+名单（decision-authz.test.ts 同款惯例）：operator "alice" ↔ 编号 "da-1"，projA 名单 */
const seedApprover = () => {
  mkdirSync(DECISION_DIR(), { recursive: true });
  writeFileSync(join(DECISION_DIR(), "accounts.json"), JSON.stringify({ alice: { id: "da-1", createdAt: 0 } }));
  setApproveAllowlist("projA", ["da-1"]);
};

const batchItem = (id: string): DecisionItem =>
  ({ itemId: id, kind: "yunxiao.create", title: `云效任务-${id}`, payload: {}, status: "pending" });

const mkBatch = (items: DecisionItem[]): DecisionRecord =>
  createDecisionRecord({
    planVersion: 3,
    workspace: "projA",
    accountId: "da-1",
    origin: { task: "plan", session: "conv-batch", step: "confirm" },
    source: "web",
    deadlineAt: NOW + 60_000,
    items,
  });

/** 进程内假 MCP 客户端：记录调用、恒返成功（可解析出工单编号） */
const fakeClient = () => {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const c = {
    calls,
    closed: false,
    call: async (tool: string, args: Record<string, unknown>): Promise<McpCallResult> => {
      calls.push({ tool, args });
      return { ok: true, text: JSON.stringify({ id: "wf-ok-1" }) };
    },
    close: () => { c.closed = true; },
  };
  return c;
};

/** 轮询等待异步执行器推进（批准即执行不阻塞 HTTP，状态落盘在响应之后） */
const waitFor = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor 超时：执行器未在预期时间内推进 item 状态");
    await new Promise((r) => setTimeout(r, 10));
  }
};

afterEach(() => {
  __setBatchClientFactoryForTest(null); // 复位默认工厂，防上一用例注入泄漏
});

describe("批准即执行与手动重跑（阶段三·任务 2）", () => {
  test("⑨approve 成功→200 {approved:true,run:'started'}、approval 落盘、执行器异步推进 pending→done+externalRef", async () => {
    initDecisionGate("projA");
    seedApprover();
    const rec = mkBatch([batchItem("it-1"), batchItem("it-2")]);
    const fake = fakeClient();
    __setBatchClientFactoryForTest(() => fake);
    const res = await postApprove(rec.id, { by: "alice" });
    expect(res.status).toBe(200);
    expect((await res.json()) as Record<string, unknown>).toEqual({ approved: true, run: "started" });
    // approval 落盘：by=账号稳定编号（非姓名），itemIds 缺省=全部 pending 项
    const saved = loadDecisionRecord(rec.id);
    expect(saved?.approval?.by).toBe("da-1");
    expect(saved?.approval?.itemIds).toEqual(["it-1", "it-2"]);
    // 执行器已触发：异步逐项串行推进至终态（能拿到 200 响应即未被阻塞）
    await waitFor(() => (loadDecisionRecord(rec.id)?.items ?? []).every((x) => x.status === "done"));
    const done = loadDecisionRecord(rec.id)!;
    expect(done.items.every((x) => x.externalRef === "wf-ok-1")).toBe(true);
    expect(fake.calls.map((c) => c.tool)).toEqual(["create_work_item", "create_work_item"]);
    expect(fake.closed).toBe(true); // 客户端按批次创建、finally close
  });

  test("⑩approve 名单默认空→403；名单外 403；幽灵 itemIds 403；缺失 404；id 格式 400；失败不落盘", async () => {
    initDecisionGate("projA");
    const rec = mkBatch([batchItem("it-1")]);
    // 验收：名单默认空（allowlist 文件不存在）→ 映射成功但名单外 → 403
    expect((await postApprove(rec.id, { by: "alice" })).status).toBe(403);
    expect(loadDecisionRecord(rec.id)?.approval).toBeNull(); // 不装成功：未签发
    // 名单外：bob 无映射 → assignAccountId 新号不在名单 → 403
    seedApprover();
    expect((await postApprove(rec.id, { by: "bob" })).status).toBe(403);
    // 幽灵 itemIds（清单校验：批准记录中不存在的 item 毫无意义）→ 403
    expect((await postApprove(rec.id, { by: "alice", itemIds: ["it-x"] })).status).toBe(403);
    expect(loadDecisionRecord(rec.id)?.approval).toBeNull();
    // 缺失记录 → 404；id 格式闸（穿越形态）→ 400
    expect((await postApprove("dc-999", { by: "alice" })).status).toBe(404);
    expect((await postApprove("../secret", { by: "alice" })).status).toBe(400);
  });

  test("⑪gate 未就绪→approve/run 一律 503（先于 body/记录判定）；cancelled→approve 423 不签发", async () => {
    const rec = mkBatch([batchItem("it-1")]);
    // gate 复位未 init：写 API 一律 503（读不受限是④的领地）
    expect(gateReady()).toBe(false);
    expect((await postApprove(rec.id, { by: "alice" })).status).toBe(503);
    expect((await postRun(rec.id)).status).toBe(503);
    initDecisionGate("projA");
    seedApprover();
    cancelDecision(rec.id, "alice", "不要了");
    expect((await postApprove(rec.id, { by: "alice" })).status).toBe(423);
    expect(loadDecisionRecord(rec.id)?.approval).toBeNull(); // 取消不继续：不签发
  });

  test("⑫itemIds 缺省=全部 pending 项；显式子集只批子集；全终态重批 run:'skipped' 不二次发起", async () => {
    initDecisionGate("projA");
    seedApprover();
    const rec = mkBatch([batchItem("it-1"), batchItem("it-2"), batchItem("it-3")]);
    setItemStatus(rec.id, "it-2", "done"); // 预置一个已终态（缺省不应纳入批准清单）
    const fake = fakeClient();
    __setBatchClientFactoryForTest(() => fake);
    expect((await postApprove(rec.id, { by: "alice" })).status).toBe(200);
    expect(loadDecisionRecord(rec.id)?.approval?.itemIds).toEqual(["it-1", "it-3"]); // 全部 pending，不含 it-2
    await waitFor(() =>
      (loadDecisionRecord(rec.id)?.items ?? []).filter((x) => x.itemId !== "it-2").every((x) => x.status === "done"),
    );
    // 显式子集重批已 done 的 it-1：批准成功（成员核验只认清单）但无可发起项 → run:"skipped"
    const res2 = await postApprove(rec.id, { by: "alice", itemIds: ["it-1"] });
    expect(res2.status).toBe(200);
    expect((await res2.json()) as Record<string, unknown>).toEqual({ approved: true, run: "skipped" });
    expect(loadDecisionRecord(rec.id)?.approval?.itemIds).toEqual(["it-1"]);
    expect(fake.calls.length).toBe(2); // 终态 item 绝不二次发起（审查重点②）
  });

  test("⑬run：无 approval 423；cancelled 423；在跑 409；无剩余 409；批准过期 423；可跑→200 异步推进", async () => {
    initDecisionGate("projA");
    seedApprover();
    expect((await postRun("dc-999")).status).toBe(404);
    expect((await postRun("../secret")).status).toBe(400);
    // 无 approval → 423（回答文本永不签发授权）
    const rec = mkBatch([batchItem("it-1"), batchItem("it-2")]);
    expect((await postRun(rec.id)).status).toBe(423);
    expect(approveItems(rec.id, "da-1", ["it-1", "it-2"], serviceNow())).toBe(true);
    // 在跑（任一批准项 claimed）→ 409 不重复触发
    setItemStatus(rec.id, "it-1", "claimed");
    expect((await postRun(rec.id)).status).toBe(409);
    // 无剩余（批准项全终态，failed/verify 也终）→ 409
    setItemStatus(rec.id, "it-1", "failed");
    setItemStatus(rec.id, "it-2", "verify");
    expect((await postRun(rec.id)).status).toBe(409);
    // 批准过期（30 分钟窗）且有 pending → 423 需重新批准
    const rec2 = mkBatch([batchItem("it-1")]);
    expect(approveItems(rec2.id, "da-1", ["it-1"], serviceNow())).toBe(true);
    setClock(() => NOW + 31 * 60_000);
    expect((await postRun(rec2.id)).status).toBe(423);
    setClock(() => NOW); // 恢复服务时钟（beforeEach 会重钉，防御性复位）
    // cancelled → 423（撤销压过一切）
    const rec3 = mkBatch([batchItem("it-1")]);
    expect(approveItems(rec3.id, "da-1", ["it-1"], serviceNow())).toBe(true);
    cancelDecision(rec3.id, "alice", "r");
    expect((await postRun(rec3.id)).status).toBe(423);
    // 可跑：批准 fresh + 有 pending → 200 {run:"started"} → 执行器异步推进至 done；全终态后再 run → 409
    const rec4 = mkBatch([batchItem("it-1")]);
    expect(approveItems(rec4.id, "da-1", ["it-1"], serviceNow())).toBe(true);
    const fake = fakeClient();
    __setBatchClientFactoryForTest(() => fake);
    const res = await postRun(rec4.id);
    expect(res.status).toBe(200);
    expect((await res.json()) as Record<string, unknown>).toEqual({ run: "started" });
    await waitFor(() => loadDecisionRecord(rec4.id)?.items[0]?.status === "done");
    expect((await postRun(rec4.id)).status).toBe(409); // 无剩余
  });

  test("⑭admin allowlist：GET 默认空→POST 写入+审计一条→GET 往返生效；非法 body 400", async () => {
    const adminDeps: AdminDeps = {
      currentWorkspace: () => "projA",
      setCurrentWorkspace: () => {},
      workspaceFile: () => join(DECISION_DIR(), "workspace.json"),
      reloadSessions: () => 0,
      testMcp: async () => ({ ok: true, message: "" }),
      refreshProviderModelsAndReload: async () => ({ endpoint: "", models: [] }),
      runTask: async () => ({}),
      memCfgCurrent: () => null,
      disposeSessionsOfRole: () => 0,
      disposeSessionsOfRoles: () => 0,
    };
    const admin = adminRoutes(adminDeps);
    const get = () =>
      admin["GET /admin/decision-allowlist"](new Request("http://x/admin/decision-allowlist")) as Promise<Response>;
    const post = (body: unknown) =>
      admin["POST /admin/decision-allowlist"](
        new Request("http://x/admin/decision-allowlist", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      ) as Promise<Response>;
    // GET 默认空（临时目录无 allowlist 文件）
    expect((await get()).status).toBe(200);
    expect((await (await get()).json()) as Record<string, unknown>).toEqual({ workspace: "projA", accountIds: [] });
    // POST 写入：落盘 + 审计一条
    const res = await post({ accountIds: ["da-1", "da-2"] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, unknown>).ok).toBe(true);
    expect(canApprove("projA", "da-1")).toBe(true); // 往返生效：approveItems 名单核验即放行
    expect(getApproveAllowlist("projA")).toEqual(["da-1", "da-2"]);
    expect((await (await get()).json()) as Record<string, unknown>).toEqual({ workspace: "projA", accountIds: ["da-1", "da-2"] });
    expect(readAudit().some((e) => e.action === "decision.allowlist" && e.object === "projA" && (e.detail ?? "").includes("da-1"))).toBe(true);
    // 非法 body → 400
    expect((await post({ accountIds: "da-1" })).status).toBe(400);
    expect((await post({})).status).toBe(400);
    expect(getApproveAllowlist("projA")).toEqual(["da-1", "da-2"]); // 非法写入不落盘
  });
});

// ========== 阶段三终审修复 1：POST /decisions 批次创建路由（批准→执行管线生产入口） ==========
//
// 入口裁决（plan:95）：批次记录创建入口 = 决策 API POST /decisions（与 GET /decisions 同路径不同
// 方法）——此前全仓生产代码唯一创建点是 ask-gate（items 恒空），带 items 的批次记录无任何生产
// 途径，批准→执行管线不可达。body {by, summary?, origin?, deadlineAt?, items:[{kind,title,payload}]}：
// 校验 by 非空（assignAccountId 幂等映射）、items 非空数组、kind ∈ {yunxiao.create,yunxiao.update}
// （越界 400）、每项 title 非空字符串；origin 缺省 {task:"batch",session:"api",step:"create"}、
// deadlineAt 缺省 now+48h、guardedWrite 包 createDecisionRecord（source:"web"、planVersion:1、
// accountId=映射编号、summary 截 120）；审计一条（action "decision.batch.create"）；返回 201 {id}。
const postCreate = (body: unknown) =>
  rt["POST /decisions"](
    new Request("http://x/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

describe("批次创建入口（阶段三终审修复 1：POST /decisions）", () => {
  test("⑮gate 未就绪→503（写 API 一律 503，先于 body 校验）", async () => {
    expect(gateReady()).toBe(false);
    const res = await postCreate({ by: "alice", items: [{ kind: "yunxiao.create", title: "x" }] });
    expect(res.status).toBe(503);
  });

  test("⑯校验：缺 by/items 400；items 空数组 400；kind 越界 400；title 空串 400；非法 body 均不落盘", async () => {
    initDecisionGate("projA");
    const before = (await (await get()).json()) as { decisions: unknown[] };
    expect((await postCreate({ items: [{ kind: "yunxiao.create", title: "x" }] })).status).toBe(400); // 缺 by
    expect((await postCreate({ by: "alice" })).status).toBe(400); // 缺 items
    expect((await postCreate({ by: "alice", items: [] })).status).toBe(400); // 空数组
    expect((await postCreate({ by: "alice", items: [{ kind: "yunxiao.delete", title: "越界 kind" }] })).status).toBe(400); // kind 白名单外
    expect((await postCreate({ by: "alice", items: [{ kind: "yunxiao.create", title: "  " }] })).status).toBe(400); // title 空串
    expect((await postCreate({ by: "alice", items: [{ kind: "yunxiao.create", title: "x", payload: "不是对象" }] })).status).toBe(400); // payload 需对象（透传形态）
    const after = (await (await get()).json()) as { decisions: unknown[] };
    expect(after.decisions.length).toBe(before.decisions.length); // 校验失败不落盘
  });

  test("⑰合法创建→201 {id}；GET /decisions/:id 往返一致（冻结清单+缺省 origin/deadlineAt+映射编号）", async () => {
    initDecisionGate("projA");
    seedApprover(); // alice ↔ da-1（assignAccountId 幂等映射命中既有编号）
    const res = await postCreate({
      by: "alice",
      items: [
        { kind: "yunxiao.create", title: "父任务", payload: { subject: "父任务", assignedTo: "u1" } },
        { kind: "yunxiao.update", title: "子任务流转", payload: { workItemId: "wf-9", status: "100014" } },
      ],
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect(id).toMatch(/^dc-\d+$/);
    // 往返一致：GET /decisions/:id 返回冻结的记录本体
    const rec = (await (await byId(id)).json()) as Record<string, any>;
    expect(rec.planVersion).toBe(1);
    expect(rec.source).toBe("web");
    expect(rec.workspace).toBe("projA"); // 写闸当前持有工作区
    expect(rec.accountId).toBe("da-1"); // by 幂等映射为账号稳定编号（非姓名）
    expect(rec.origin).toEqual({ task: "batch", session: "api", step: "create" }); // 缺省 origin
    expect(rec.deadlineAt).toBe(NOW + 48 * 3600_000); // 缺省期限 = now+48h（冻结时钟下精确）
    expect(rec.answers).toBeNull();
    expect(rec.approval).toBeNull();
    expect(rec.resumeFlag).toBe("none");
    expect(rec.items).toEqual([
      { itemId: "it-1", kind: "yunxiao.create", title: "父任务", payload: { subject: "父任务", assignedTo: "u1" }, status: "pending" },
      { itemId: "it-2", kind: "yunxiao.update", title: "子任务流转", payload: { workItemId: "wf-9", status: "100014" }, status: "pending" },
    ]); // payload 透传冻结、itemId 服务端生成、status 恒 pending
    expect(rec.summary).toBeUndefined(); // 缺省摘要由 items title 派生（仅列表投影 summarize，记录本体不带）
    const list = (await (await get()).json()) as { decisions: Array<{ id: string; summary: string }> };
    expect(list.decisions.find((d) => d.id === id)?.summary).toContain("父任务"); // 列表投影派生摘要
  });

  test("⑱显式 origin/deadlineAt/summary 透传（summary 截 120）；审计一条 decision.batch.create", async () => {
    initDecisionGate("projA");
    seedApprover();
    const res = await postCreate({
      by: "alice",
      summary: "长摘要".repeat(60), // >120 字符 → 截断
      origin: { task: "T-9", session: "conv-9", step: "confirm" },
      deadlineAt: NOW + 3600_000,
      items: [{ kind: "yunxiao.create", title: "单条", payload: {} }],
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const rec = loadDecisionRecord(id)!;
    expect(rec.origin).toEqual({ task: "T-9", session: "conv-9", step: "confirm" });
    expect(rec.deadlineAt).toBe(NOW + 3600_000);
    expect(rec.summary).toBe("长摘要".repeat(40)); // 恰 120 字符（3 字符 ×40）
    expect(readAudit().some((e) => e.action === "decision.batch.create" && e.object === id)).toBe(true);
  });

  test("⑲执行链路闭合：创建→approve→执行器异步跑通 done+externalRef（生产入口端到端）", async () => {
    initDecisionGate("projA");
    seedApprover();
    const fake = fakeClient();
    __setBatchClientFactoryForTest(() => fake);
    const res = await postCreate({
      by: "alice",
      summary: "冒烟批次",
      items: [{ kind: "yunxiao.create", title: "端到端父任务", payload: {} }],
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const approve = await postApprove(id, { by: "alice" });
    expect(approve.status).toBe(200);
    expect((await approve.json()) as Record<string, unknown>).toEqual({ approved: true, run: "started" });
    await waitFor(() => loadDecisionRecord(id)?.items[0]?.status === "done");
    const done = loadDecisionRecord(id)!;
    expect(done.items[0].externalRef).toBe("wf-ok-1");
    expect(fake.calls.map((c) => c.tool)).toEqual(["create_work_item"]);
  });

  test("⑳终审修复 2：过期记录批准→410「待确认已过期，需新请求」，不签发不触发执行（时间边界 fail-closed）", async () => {
    initDecisionGate("projA");
    seedApprover();
    // 超期数天的 pending 批次：修复前 approve 直接签发并触发执行（submitAnswers 对过期是 410，
    // 批准侧却放行——同一时间边界两套语义；规格明文「过期需新请求」）
    // 超期数天的 pending 批次：修复前 approve 直接签发并触发执行（submitAnswers 对过期是 410，
    // 批准侧却放行——同一时间边界两套语义；规格明文「过期需新请求」）；未过期同模式可达见⑲
    const stale = createDecisionRecord({
      planVersion: 1,
      workspace: "projA",
      accountId: "da-1",
      origin: { task: "batch", session: "api", step: "create" },
      source: "web",
      deadlineAt: NOW - 3 * 24 * 3600_000, // 超期 3 天
      items: [batchItem("it-1")],
    });
    const fake = fakeClient();
    __setBatchClientFactoryForTest(() => fake);
    const res = await postApprove(stale.id, { by: "alice" });
    expect(res.status).toBe(410);
    expect(((await res.json()) as { error?: string }).error).toContain("待确认已过期");
    expect(loadDecisionRecord(stale.id)?.approval).toBeNull(); // 不签发（盘上零授权）
    expect(fake.calls).toEqual([]); // 不触发执行
    // 恰好到期仍有效（与 submitAnswers 恰好到期边界一致：晚于才过期）
    const edge = createDecisionRecord({
      planVersion: 1,
      workspace: "projA",
      accountId: "da-1",
      origin: { task: "batch", session: "api", step: "create" },
      source: "web",
      deadlineAt: NOW,
      items: [batchItem("it-1")],
    });
    expect((await postApprove(edge.id, { by: "alice" })).status).toBe(200);
  });

  test("㉑终审修复 3(b)：verify/failed 项显式重批→重置 pending→执行器重跑；隐式重批不得重置终态项", async () => {
    initDecisionGate("projA");
    seedApprover();
    // 歧义转待核实（模拟超时停批）→ 隐式重批（itemIds 缺省=全部 pending=空）→ 403，verify 不被重置
    const v = mkBatch([batchItem("it-1")]);
    expect(approveItems(v.id, "da-1", ["it-1"], serviceNow())).toBe(true);
    setItemStatus(v.id, "it-1", "verify");
    expect((await postApprove(v.id, { by: "alice" })).status).toBe(403); // 空清单拒绝（fail-closed）
    expect(loadDecisionRecord(v.id)?.items[0]?.status).toBe("verify"); // 终态不被隐式重置
    // 人工核实确认未写入 → 显式重批该项（恢复路径：绝不自动重发，这是人汇显式动作）
    // → 状态重置 pending → 批准即执行 → fake 这次成功 → done
    const fake = fakeClient();
    __setBatchClientFactoryForTest(() => fake);
    const res = await postApprove(v.id, { by: "alice", itemIds: ["it-1"] });
    expect(res.status).toBe(200);
    expect((await res.json()) as Record<string, unknown>).toEqual({ approved: true, run: "started" });
    await waitFor(() => loadDecisionRecord(v.id)?.items[0]?.status === "done");
    expect(loadDecisionRecord(v.id)?.items[0]?.externalRef).toBe("wf-ok-1");
    expect(fake.calls.length).toBe(1); // verify 项重跑一次成功（不再终态 skip）
    // 隐式重批在有 pending 时：批准清单只含 pending，failed 项不被重置（绝不自动重发）
    const f = mkBatch([batchItem("it-1"), batchItem("it-2")]);
    expect(approveItems(f.id, "da-1", ["it-1", "it-2"], serviceNow())).toBe(true);
    setItemStatus(f.id, "it-1", "failed"); // business 失败停批（it-2 仍 pending）
    const fake2 = fakeClient();
    __setBatchClientFactoryForTest(() => fake2);
    expect((await postApprove(f.id, { by: "alice" })).status).toBe(200); // 缺省=全部 pending=[it-2]
    expect(loadDecisionRecord(f.id)?.approval?.itemIds).toEqual(["it-2"]); // 清单不含终态项
    expect(loadDecisionRecord(f.id)?.items.find((x) => x.itemId === "it-1")?.status).toBe("failed"); // 不重置
    await waitFor(() => loadDecisionRecord(f.id)?.items.find((x) => x.itemId === "it-2")?.status === "done");
    expect(fake2.calls.length).toBe(1); // 只跑 it-2，failed 绝不自动重发
  });
});


test("⑳approve by 缺省（单人模式空串）回退本机用户名；by 非 string 仍 400", async () => {
  initDecisionGate("projA");
  const u = userInfo().username;
  mkdirSync(DECISION_DIR(), { recursive: true });
  writeFileSync(join(DECISION_DIR(), "accounts.json"), JSON.stringify({ [u]: { id: "da-1", createdAt: 0 } }));
  setApproveAllowlist("projA", ["da-1"]);
  const rec = mkBatch([batchItem("it-1")]);
  __setBatchClientFactoryForTest(() => fakeClient());
  const badRes = await postApprove(rec.id, { by: 123 });
  expect(badRes.status).toBe(400);
  const res = await postApprove(rec.id, { by: "" });
  expect(res.status).toBe(200);
  expect((await res.json()) as Record<string, unknown>).toEqual({ approved: true, run: "started" });
  expect(loadDecisionRecord(rec.id)?.approval?.by).toBe("da-1");
});
