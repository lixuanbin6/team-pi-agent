// runner.ts — 模式 C H1：runner 注册/心跳/清单三端点
//   POST /runner/register  {name, capabilities:[], nets?:[]} → {runnerId, token}（auth：operator Bearer 同权——
//                          全局 authGate 已覆盖 on 模式；bootstrap/off 即「首 token bootstrap」的开放面，与全部管理路由一致）
//   POST /runner/heartbeat {runnerId} + Bearer <runner token> → {ok, intervalMs:30000}
//                          （runner token 不是 operator token——kernel 闸豁免此路径（auth.isExemptPath），route 内自校验）
//   GET /runners           operator 闸 → {list:[{name,online,capabilities,nets,lastSeen}]}（看板用，脱敏无 token）
// v1 不含 poll/report（任务派发属 H2）；revoke 仅 hub 层 API（改 runners.json 或后续管理面接入）。
import { heartbeatRunner, listRunners, registerRunner } from "../core/runner-hub";
import type { RouteTable } from "./types";

export interface RunnerRouteDeps {
  /** hub 函数可注入替身（单测不落真实 runners.json）；缺省用真实现 */
  register?: typeof registerRunner;
  heartbeat?: typeof heartbeatRunner;
  list?: typeof listRunners;
}

const badRequest = (error: string) => Response.json({ error }, { status: 400 });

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
    const m = /^Bearer\s+(.+)$/i.exec((req.headers.get("authorization") ?? "").trim());
    const f = d.heartbeat ?? heartbeatRunner;
    const res = f(String(body.runnerId ?? ""), m?.[1] ?? "");
    return res.ok ? Response.json(res) : Response.json(res, { status: 401 });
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
