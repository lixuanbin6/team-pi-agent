// runner.ts — 模式 C：runner 注册/心跳/清单（H1）+ poll 分发/result 回填（H2）五端点
//   POST /runner/register  {name, capabilities:[], nets?:[]} → {runnerId, token}（auth：operator Bearer 同权——
//                          全局 authGate 已覆盖 on 模式；bootstrap/off 即「首 token bootstrap」的开放面，与全部管理路由一致）
//   POST /runner/heartbeat {runnerId} + Bearer <runner token> → {ok, intervalMs:30000}
//                          （runner token 不是 operator token——kernel 闸豁免此路径（auth.isExemptPath），route 内自校验）
//   POST /runner/poll      {runnerId} + Bearer → {ok, intervalMs:30000, calls:[{callId,tool,args}...]}
//                          （poll 即心跳：lastSeen 在 poll 刷新，runner 侧无需单独 heartbeat；kernel 闸同豁免，route 内自校验）
//   POST /runner/result    {runnerId, callId, ok, result?, error?, truncated?} + Bearer → {ok:true}（中心 resolve 在途 Promise）
//                          （401 错 token / 403 租约归属不符 / 404 未知 callId——均已结构化）
//   GET  /runners          operator 闸 → {list:[{name,online,capabilities,nets,lastSeen}]}（看板用，脱敏无 token）
// revoke 仅 hub 层 API（改 runners.json 或后续管理面接入）。
import { heartbeatRunner, listRunners, pollForRunner, registerRunner, resultForRunner, type RemoteCallResult } from "../core/runner-hub";
import type { RouteTable } from "./types";

export interface RunnerRouteDeps {
  /** hub 函数可注入替身（单测不落真实 runners.json/内存队列）；缺省用真实现 */
  register?: typeof registerRunner;
  heartbeat?: typeof heartbeatRunner;
  list?: typeof listRunners;
  poll?: typeof pollForRunner;
  result?: typeof resultForRunner;
}

const badRequest = (error: string) => Response.json({ error }, { status: 400 });

/** runner token 从 Bearer header 自证（非 operator token；kernel 闸豁免 poll/heartbeat/result 三路径） */
const bearerToken = (req: Request): string =>
  /^Bearer\s+(.+)$/i.exec((req.headers.get("authorization") ?? "").trim())?.[1] ?? "";

async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const raw = await req.json();
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  } catch { return {}; }
}

export const runnerRoutes = (d: RunnerRouteDeps = {}): RouteTable => ({
  "POST /runner/register": async (req: Request) => {
    const body = await readBody(req);
    const f = d.register ?? registerRunner;
    try {
      const { runnerId, token } = f(String(body.name ?? ""), body.capabilities as string[], { nets: body.nets as string[] | undefined });
      return Response.json({ runnerId, token });
    } catch (e) {
      return badRequest((e as Error)?.message ?? "注册失败");
    }
  },

  "POST /runner/heartbeat": async (req: Request) => {
    const body = await readBody(req);
    const f = d.heartbeat ?? heartbeatRunner;
    const res = f(String(body.runnerId ?? ""), bearerToken(req));
    return res.ok ? Response.json(res) : Response.json(res, { status: 401 });
  },

  "POST /runner/poll": async (req: Request) => {
    const body = await readBody(req);
    const f = d.poll ?? pollForRunner;
    const res = f(String(body.runnerId ?? ""), bearerToken(req));
    return res.ok ? Response.json(res) : Response.json(res, { status: 401 });
  },

  "POST /runner/result": async (req: Request) => {
    const body = await readBody(req);
    const callId = String(body.callId ?? "").trim();
    if (!callId) return badRequest("缺少 callId");
    const f = d.result ?? resultForRunner;
    const outcome: RemoteCallResult = {
      ok: body.ok === true,
      ...(body.result !== undefined ? { result: body.result } : {}),
      ...(typeof body.error === "string" ? { error: body.error } : {}),
      ...(body.truncated === true ? { truncated: true } : {}),
    };
    const res = f(String(body.runnerId ?? ""), bearerToken(req), callId, outcome);
    return res.ok ? Response.json(res) : Response.json(res, { status: res.status });
  },

  "GET /runners": () => {
    const list = (d.list ?? listRunners)();
    return Response.json({
      generatedAt: new Date().toISOString(),
      count: list.length,
      onlineCount: list.filter((r) => r.online).length,
      list,
    });
  },
});
