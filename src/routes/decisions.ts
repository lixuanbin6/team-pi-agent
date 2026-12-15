// decisions.ts — 决策 REST API + SSE 事件（统一决策阶段二·任务 4）
//
// 接口节（已定，不得改名）：
//   GET  /decisions?session=<key> → { decisions: Array<{id,state,label,deadlineAt,planVersion,workspace,origin,summary}> }
//   GET  /decisions/:id           → 完整记录 + state（半截/缺失 404）
//   POST /decisions/:id/answers   → body {by, values}；submitAnswers 结果 1:1 映射 200/409/410/404/423
//                                    （ok/answered/expired/not-found/cancelled）
//   POST /decisions/:id/cancel    → body {by, reason?}；cancelDecision 结果映射 200/404
//   POST /decisions/:id/approve   → body {by, itemIds?}；路由内 assignAccountId(by) 幂等映射→
//                                    approveItems（存活+名单+清单校验）→ 200 {approved:true, run:"started"|"skipped"}
//                                    失败 403（名单外/已删/清单非法）、404、423（cancelled）；
//                                    itemIds 缺省=全部 pending 项；成功后异步触发执行器（批准即执行）
//   POST /decisions/:id/run       → 手动重跑。路由侧预判（控制者裁决）：无 approval→423；在跑/
//                                    无剩余→409；批准过期→423；有 pending→触发执行器 200 {run:"started"}
//                                   （执行器内 remaining 非空仅作兜底信号）
//
// 全局约束落点：
// - 决策 API 是唯一网页/桌面写入口：写路径全部包 guardedWrite（decision-gate）；
//   gateReady false 时写 API 一律 503（先于 body 校验，"一律"语义），读接口不受限。
// - 落盘失败不装成功：store 抛错原样捕获 → 500 且返回体含 error，记录保持原状。
// - 每次成功变更 emit(bus,"pi:decision",{id,state})；冲突/失败不是变更，不发事件。
//   修复循环第 1 轮·🟡 裁定：同值重投（store 去重返回 ok:true 不落盘）也 emit——store 接口
//   已钉死无法区分"本次写入"与"去重命中"，路由层不造第二份判定；前端按 {id,state} 幂等
//   消费，重复帧无害（与 cancel 侧幂等再取消也 emit 口径一致）。
// - id 格式闸（修复循环第 1 轮·🔴 路径穿越裁决）：服务端生成的记录 id 恒为 dc-N（
//   decision-store nextRecordId），解码后不匹配 /^dc-\d+$/ 的一律 400——kernel 对编码
//   pathname 跑 [^/]+ 后 decodeURIComponent，%2F 可穿透进 id；store 的 recordFile 是
//   join(records, `${id}.json`)，无格式闸则 ../ 读原语可读 records 外任意含字符串 id 的
//   JSON、写原语可覆盖无 deadlineAt 字段的 JSON（过期关卡对 undefined 恒 false）。
//   校验放路由入口（非 kernel：格式语义属决策域；非 store：拒绝应在触盘前）。
// - 无模块级内存状态：每次请求即读 DECISION_DIR()，状态经 deriveDecisionState 现推导。
//
// summary 语义（计划未钉死字段内容，此处落裁定并注释）：记录自带 string summary 时
// 原样透传（为任务 5 ask 记录预留直填口）；否则由 items title 以「、」连接派生；
// 无 items → 空串。
import { emit } from "../core/bus";
import { listDecisions, listSessionDecisions, deriveDecisionState, STATE_LABEL, type DecisionState } from "../core/decision-board";
import { submitAnswers, cancelDecision, loadDecisionRecord, serviceNow, type DecisionRecord } from "../core/decision-store";
import { gateReady, guardedWrite } from "../core/decision-gate";
import { assignAccountId } from "../core/decision-accounts";
import { approveItems } from "../core/decision-authz";
import { executeApprovedBatch } from "../core/yunxiao-exec";
import { routeParam, type RouteTable } from "./types";

/** 提交冲突的 402~422 状态映射表（接口节 1:1，缺项不可） */
const ANSWER_STATUS: Record<"answered" | "expired" | "not-found" | "cancelled", number> = {
  answered: 409,
  expired: 410,
  "not-found": 404,
  cancelled: 423,
};
const ANSWER_ERROR: Record<"answered" | "expired" | "not-found" | "cancelled", string> = {
  answered: "该决策已被回答且答案不同（冲突，首个合法提交胜出）",
  expired: "决策已过期限，不再接受答案",
  "not-found": "决策记录不存在",
  cancelled: "决策已取消，不再接受答案",
};

/** 写闸未就绪的统一 503（决策写 API 一律 503；读不受限） */
const gateUnavailable = () =>
  Response.json({ ok: false, error: "决策写闸未就绪（kernel 未取得工作区决策锁），决策写接口暂不可用，请稍后重试" }, { status: 503 });

/** id 格式闸：合法记录 id 恒为 dc-N；非法（含穿越形态）一律 400，不触达 store */
const DECISION_ID = /^dc-\d+$/;
const badId = (id: string) =>
  Response.json({ ok: false, error: `决策 id 格式非法（应为 dc-N）：${id}` }, { status: 400 });

/** 成功变更后发 SSE：pi:decision {id,state}，state 由落盘记录现推导（不内存缓存） */
function emitDecisionChanged(id: string): void {
  const record = loadDecisionRecord(id);
  if (!record) return; // 写成功后立回读理论不可达；防御：宁缺不假
  emit({ type: "pi:decision", id, state: deriveDecisionState(record, serviceNow()) });
}

/** 批次执行异步 fire（批准即执行，不阻塞 HTTP）。执行器内部错误自落 verify/failed（任务 1 状态机），
 * 这里只兜 record 级异常（记录消失/无批准——批准成功后理论不可达）记日志，不抛出不装成功。 */
function fireExecutor(recordId: string): void {
  void executeApprovedBatch(recordId).catch((e) => {
    console.error(`[decision] 批次执行失败 ${recordId}：${(e as Error).message}`);
  });
}

/** 批准后是否触发执行器：存在可发起项（pending）且批次未在跑（无 claimed）→ started；
 * 批准项全终态（无 pending，重批已成功项）或已有批次在跑 → skipped——不二次发起（审查重点②：
 * 同一条目绝不重复执行；在跑批次的余项由在跑执行器自己处理，单飞锁兑底）。 */
function approveRunDecision(id: string, itemIds: string[]): "started" | "skipped" {
  const record = loadDecisionRecord(id);
  if (!record) return "skipped"; // 批准成功后立回读理论不可达；防御：宁折不发
  const set = new Set(itemIds);
  const approved = record.items.filter((x) => set.has(x.itemId));
  const runnable = approved.some((x) => x.status === "pending");
  const inflight = approved.some((x) => x.status === "claimed");
  return runnable && !inflight ? "started" : "skipped";
}

/** summary：记录自带则透传，否则 items title 派生（见头注释裁定） */
const summarize = (record: DecisionRecord): string => {
  const own = (record as { summary?: unknown }).summary;
  if (typeof own === "string") return own;
  return Array.isArray(record.items) ? record.items.map((x) => x.title).join("、") : "";
};

export const decisionsRoutes = (): RouteTable => ({
  // GET /decisions?session=<key> → 列表投影（label 来自 STATE_LABEL，前端不做第二份状态逻辑）
  "GET /decisions": (req) => {
    const session = new URL(req.url).searchParams.get("session");
    const list = session !== null ? listSessionDecisions(session) : listDecisions();
    return Response.json({
      decisions: list.map((d) => ({
        id: d.id,
        state: d.state as DecisionState,
        label: STATE_LABEL[d.state],
        deadlineAt: d.deadlineAt,
        planVersion: d.planVersion,
        workspace: d.workspace,
        origin: d.origin,
        summary: summarize(d),
      })),
    });
  },

  // GET /decisions/:id → 完整记录 + state；半截/缺失（loadDecisionRecord null）→ 404
  "GET /decisions/:id": (req) => {
    const id = routeParam(req, "id");
    if (!DECISION_ID.test(id)) return badId(id);
    const record = loadDecisionRecord(id);
    if (!record) return Response.json({ ok: false, error: `决策记录不存在或已损坏：${id}` }, { status: 404 });
    return Response.json({ ...record, state: deriveDecisionState(record, serviceNow()) });
  },

  // POST /decisions/:id/answers body {by, values} → 200/409/410/404/423
  "POST /decisions/:id/answers": async (req) => {
    const id = routeParam(req, "id");
    if (!gateReady()) return gateUnavailable(); // 一律 503，先于 body 校验
    if (!DECISION_ID.test(id)) return badId(id);
    const body = (await req.json().catch(() => null)) as { by?: unknown; values?: unknown } | null;
    const by = typeof body?.by === "string" ? body.by : "";
    const values = body?.values !== null && typeof body?.values === "object" && !Array.isArray(body.values)
      ? (body.values as Record<string, string>)
      : null;
    if (!by || !values || typeof values !== "object") {
      return Response.json({ ok: false, error: "body 需含 by（string）与 values（对象）" }, { status: 400 });
    }
    try {
      const res = guardedWrite(() => submitAnswers(id, by, values));
      if (!res.ok) {
        return Response.json({ ok: false, reason: res.reason, error: ANSWER_ERROR[res.reason] }, { status: ANSWER_STATUS[res.reason] });
      }
      emitDecisionChanged(id);
      return Response.json({ ok: true });
    } catch (e) {
      // 落盘失败不装成功：500 + error；guardedWrite 对 fn 自身异常不重试（防重复副作用）
      return Response.json({ ok: false, error: `决策落盘失败：${(e as Error).message}` }, { status: 500 });
    }
  },

  // POST /decisions/:id/cancel body {by, reason?} → 200/404
  "POST /decisions/:id/cancel": async (req) => {
    const id = routeParam(req, "id");
    if (!gateReady()) return gateUnavailable();
    if (!DECISION_ID.test(id)) return badId(id);
    const body = (await req.json().catch(() => null)) as { by?: unknown; reason?: unknown } | null;
    const by = typeof body?.by === "string" ? body.by : "";
    if (!by) return Response.json({ ok: false, error: "body 需含 by（string）" }, { status: 400 });
    const reason = typeof body?.reason === "string" && body.reason ? body.reason : "user-cancel";
    try {
      const ok = guardedWrite(() => cancelDecision(id, by, reason));
      if (!ok) return Response.json({ ok: false, error: `决策记录不存在：${id}` }, { status: 404 });
      emitDecisionChanged(id); // 幂等再取消也是 200 变更面：仍发事件（state 不变，前端可幂等消化）
      return Response.json({ ok: true });
    } catch (e) {
      return Response.json({ ok: false, error: `决策落盘失败：${(e as Error).message}` }, { status: 500 });
    }
  },

  // POST /decisions/:id/approve body {by, itemIds?} → 200 {approved:true, run:"started"|"skipped"}
  // 失败：403（名单外/账号已删/清单非法——approveItems 单一 false 不细分，fail-closed）、
  // 404（记录缺失）、423（cancelled）、400（body/id 格式）。
  // 批准即执行：成功后异步触发执行器（不阻塞 HTTP），进度经 setItemStatus + pi:decision 暴露。
  "POST /decisions/:id/approve": async (req) => {
    const id = routeParam(req, "id");
    if (!gateReady()) return gateUnavailable(); // 一律 503，先于 body 校验
    if (!DECISION_ID.test(id)) return badId(id);
    const body = (await req.json().catch(() => null)) as { by?: unknown; itemIds?: unknown } | null;
    const by = typeof body?.by === "string" ? body.by : "";
    if (!by) return Response.json({ ok: false, error: "body 需含 by（string，操作者名；路由内幂等映射为账号编号再核验）" }, { status: 400 });
    let itemIds: string[] | null = null; // null = 缺省 → 全部 pending 项
    if (body?.itemIds !== undefined && body?.itemIds !== null) {
      if (!Array.isArray(body.itemIds) || !body.itemIds.every((x) => typeof x === "string")) {
        return Response.json({ ok: false, error: "itemIds 需为 string 数组（缺省=全部 pending 项）" }, { status: 400 });
      }
      itemIds = body.itemIds as string[];
    }
    const record = loadDecisionRecord(id);
    if (!record) return Response.json({ ok: false, error: `决策记录不存在：${id}` }, { status: 404 });
    if (record.cancelled) return Response.json({ ok: false, error: "决策已取消，不再接受批准" }, { status: 423 });
    // 幂等映射：operator 名 → 稳定编号（换名不换号，已映射则原号返回）；核验/签发只认编号
    const accountId = assignAccountId(by);
    const target = itemIds ?? record.items.filter((x) => x.status === "pending").map((x) => x.itemId);
    let ok: boolean;
    try {
      // 签发核验+落盘（存活+名单+清单校验在 approveItems 内，fail-closed）全在写闸临界区
      ok = guardedWrite(() => approveItems(id, accountId, target, serviceNow()));
    } catch (e) {
      return Response.json({ ok: false, error: `决策落盘失败：${(e as Error).message}` }, { status: 500 });
    }
    if (!ok) {
      // 名单外/已删/空清单/幽灵 item 均汇于此；先置 cancelled 判定已拦截，所以这里不含 423 面
      // （校验与落盘间记录被取消的竞态也落此处：setApproval 对 cancelled 拒写，fail-closed 可接受）
      return Response.json(
        { ok: false, error: "批准被拒：操作者不在该工作区批准名单、账号已删除，或清单非法（名单默认空=禁止批准）" },
        { status: 403 },
      );
    }
    emitDecisionChanged(id);
    const run = approveRunDecision(id, target);
    if (run === "started") fireExecutor(id);
    return Response.json({ approved: true, run });
  },

  // POST /decisions/:id/run → 手动重跑。路由侧预判（控制者裁决：loadDecisionRecord+deriveDecisionState）：
  //   gateReady false→503；id 格式→400；记录缺失→404；cancelled→423；无 approval→423；
  //   在跑（任一批准项 claimed，≈十态 executing）→409；无剩余（批准项无 pending，含全终态）→409；
  //   批准过期（有 pending 但超 30 分钟窗）→423 重新批准；否则触发执行器 200 {run:"started"}。
  //   执行器内 remaining 非空仅作兜底信号（此处预判到不了的并发竞态，由单飞锁拦住不二次发起）。
  //   注：failed/verify 是终态但同批后续 pending 项可继续——这正是手动重跑存在的意义，
  //   十态 failed/verify 不代表无剩余，故以批准域 pending 直查而非 state 分支。
  "POST /decisions/:id/run": (req) => {
    const id = routeParam(req, "id");
    if (!gateReady()) return gateUnavailable(); // 一律 503，先于一切
    if (!DECISION_ID.test(id)) return badId(id);
    const record = loadDecisionRecord(id);
    if (!record) return Response.json({ ok: false, error: `决策记录不存在：${id}` }, { status: 404 });
    const state = deriveDecisionState(record, serviceNow());
    if (state === "cancelled") return Response.json({ ok: false, error: "决策已取消，不再执行" }, { status: 423 });
    if (!record.approval) {
      return Response.json(
        { ok: false, error: "该决策无批准（授权仅来自 POST approve 显式动作，回答文本永不签发），无可执行批次" },
        { status: 423 },
      );
    }
    const set = new Set(record.approval.itemIds);
    const approved = record.items.filter((x) => set.has(x.itemId));
    if (approved.some((x) => x.status === "claimed")) {
      return Response.json({ ok: false, error: "批次正在执行（存在 claimed 项），不重复触发" }, { status: 409 });
    }
    if (!approved.some((x) => x.status === "pending")) {
      return Response.json({ ok: false, error: "无剩余可执行项（批准项全部终态，failed/verify 项不可原地重试）" }, { status: 409 });
    }
    if (serviceNow() > record.approval.expiresAt) {
      return Response.json({ ok: false, error: "批准已过 30 分钟窗失效，请重新批准后再执行" }, { status: 423 });
    }
    fireExecutor(id);
    return Response.json({ run: "started" });
  },
});
