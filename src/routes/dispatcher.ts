// dispatcher.ts — 模式 C H4：中心任务派发器三端点（手动推单/队列看板/过期重派）
//   POST /dispatch/enqueue {ticketId, stage?, labels?, command?} → 200 {task}
//                          （operator token 鉴权——非 isExemptPath 豁免路径，kernel 闸自动覆盖）
//                          灰度关 → 403 {error}（DispatchError:disabled）；同票同阶段在途 → 409（locked）
//   GET  /dispatch/queue → {counts:{pending,dispatched,running,done,failed,expired}, activeCount, entries}
//                          （看板数据透出：各状态多少、每单当前持有者；前端 v1 不动，数据先行）
//   POST /dispatch/requeue {ticketId} → 200 {task}（终态 → pending 重新入队，预算重置；在途 → 409）
// hub/queue 函数经 deps 注入替身（单测不碰真实队列/state.json）；缺省用真实现。
import {
  enqueueDispatch, queueSnapshot, requeueDispatch,
  DispatchError, type DispatchTask, type QueueSnapshot,
} from "../core/dispatcher";
import type { RouteTable } from "./types";

export interface DispatcherRouteDeps {
  enqueue?: typeof enqueueDispatch;
  queue?: () => QueueSnapshot;
  requeue?: typeof requeueDispatch;
  /** 工单存在性校验注入（缺省 dispatcher 内部查 state.json） */
  ticketExists?: (id: string) => boolean;
}

const badRequest = (error: string) => Response.json({ error }, { status: 400 });

/** DispatchError.code → HTTP 状态：disabled=403 / 锁与在途=409 / 未知=404 / 其余=400 */
function errorResponse(e: unknown): Response {
  if (e instanceof DispatchError) {
    const status = e.code === "disabled" ? 403
      : (e.code === "locked" || e.code === "in-flight") ? 409
      : (e.code === "unknown-ticket" || e.code === "unknown-task") ? 404
      : 400;
    return Response.json({ error: e.message, code: e.code }, { status });
  }
  return badRequest((e as Error)?.message ?? "派发操作失败");
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const raw = await req.json();
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  } catch { return {}; }
}

const taskView = (t: DispatchTask) => ({ ...t, state: t.state });

export const dispatcherRoutes = (d: DispatcherRouteDeps = {}): RouteTable => ({
  "POST /dispatch/enqueue": async (req: Request) => {
    const body = await readBody(req);
    const ticketId = String(body.ticketId ?? "").trim();
    if (!ticketId) return badRequest("缺少 ticketId");
    const f = d.enqueue ?? enqueueDispatch;
    try {
      const task = f(ticketId, {
        stage: typeof body.stage === "string" ? body.stage : undefined,
        labels: Array.isArray(body.labels) ? body.labels as string[] : undefined,
        command: typeof body.command === "string" ? body.command : undefined,
        ...(d.ticketExists ? { ticketExists: d.ticketExists } : {}),
      });
      return Response.json({ ok: true, task: taskView(task) });
    } catch (e) {
      return errorResponse(e);
    }
  },

  "GET /dispatch/queue": () => {
    const snap = (d.queue ?? queueSnapshot)();
    return Response.json(snap);
  },

  "POST /dispatch/requeue": async (req: Request) => {
    const body = await readBody(req);
    const ticketId = String(body.ticketId ?? "").trim();
    if (!ticketId) return badRequest("缺少 ticketId");
    const f = d.requeue ?? requeueDispatch;
    try {
      const task = f(ticketId);
      return Response.json({ ok: true, task: taskView(task) });
    } catch (e) {
      return errorResponse(e);
    }
  },
});
