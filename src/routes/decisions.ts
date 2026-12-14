// decisions.ts — 决策 REST API + SSE 事件（统一决策阶段二·任务 4）
//
// 接口节（已定，不得改名）：
//   GET  /decisions?session=<key> → { decisions: Array<{id,state,label,deadlineAt,planVersion,workspace,origin,summary}> }
//   GET  /decisions/:id           → 完整记录 + state（半截/缺失 404）
//   POST /decisions/:id/answers   → body {by, values}；submitAnswers 结果 1:1 映射 200/409/410/404/423
//                                    （ok/answered/expired/not-found/cancelled）
//   POST /decisions/:id/cancel    → body {by, reason?}；cancelDecision 结果映射 200/404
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
});
