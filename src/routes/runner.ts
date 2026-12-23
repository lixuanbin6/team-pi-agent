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
//   GET  /runner/download/agent.ts   公开分发：runner 代理源码（零依赖单文件，bun 直接跑）——换机自助接入的地基
//   GET  /runner/setup.sh            公开分发：一键安装+常驻（token 参数→config.json→launchd/systemd 开机自启）
//                                    （runner/install.sh 豁免 operator 闸：新终端零凭据 bootstrap 的前提；
//                                     脚本本身无凭据，token 由使用者在启动时 export——泄露面仅为公开代码与端点地址）
// revoke 仅 hub 层 API（改 runners.json 或后续管理面接入）。
import { readFileSync } from "node:fs";
import { resolve as pathResolve } from "node:path";
import { heartbeatRunner, listRunners, pollForRunner, registerRunner, resultForRunner, type RemoteCallResult } from "../core/runner-hub";
import { emit } from "../core/bus";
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
    const res = f(String(body.runnerId ?? ""), bearerToken(req), {
      capabilities: Array.isArray(body.capabilities) ? body.capabilities.map(String) : undefined,
    });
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
    // D-5 闭环：任务包（本地 agent 循环）完成 → 结果写入工单事件流（看板活动台账可见，中心记账）。
    // Pi Desk 回传时带 tool:"task-package" + ticketId + summary——dispatch tool 形态的 result 落工单台账。
    if (res.ok && body.tool === "task-package" && body.ticketId) {
      try {
        const { appendTicketEvent } = require("../core/tickets") as { appendTicketEvent: (id: string, ev: unknown) => unknown };
        appendTicketEvent(String(body.ticketId), {
          type: "gate", operator: "runner:task-package", action: outcome.ok ? "task-done" : "task-failed",
          stage: String(body.stage ?? "developing"), at: new Date().toISOString(),
          message: outcome.ok ? `本地循环完成：${String(body.summary ?? "").slice(0, 400)}` : `本地循环失败：${String(body.error ?? "").slice(0, 300)}`,
        });
      } catch { /* 事件写入失败不影响 result resolve */ }
      // F-1 对话即任务包：会话式指令（instruction 带 [会话 id:role] 前缀）→ 结果写会话历史 + SSE 推流，
      // WebView 对话流实时显示本机执行的回复（对话闭环：本地跑、中心记、看板见）。
      const convMatch = /^\[会话 ([^\]]+)\]/.exec(String((body as any).instruction ?? ""));
      if (convMatch) {
        try {
          const { appendHist, curSeq } = require("../core/history") as { appendHist: (k: string, who: string, text: string) => unknown; curSeq: (k: string) => number };
          const convKey = String(convMatch[1]);
          const reply = outcome.ok ? String(body.result ?? "") : `❌ 本地执行失败：${String(body.error ?? "")}`;
          appendHist(convKey, "assistant", reply);
          emit({ key: convKey, type: "agent-message", text: reply, at: new Date().toISOString() });
          emit({ key: convKey, type: "done", at: new Date().toISOString() });
        } catch { /* 会话回写失败不影响 dispatch 结算 */ }
      }
    }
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

  // ── 公开分发：换机/新终端自助接入（「终端不挑机器，跟用户走」）──
  // agent.ts 源码随 kernel 仓库分发（kernel 与代理同源升级：升中心即分发新版）。
  "GET /runner/download/agent.ts": () => {
    try {
      const src = readFileSync(pathResolve(import.meta.dir, "../../runner-client/agent.ts"), "utf8");
      return new Response(src, {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    } catch {
      return Response.json({ error: "agent.ts 源文件缺失（kernel 部署不完整）" }, { status: 500 });
    }
  },

  "GET /runner/setup.sh": (req: Request) => {
    const url = new URL(req.url);
    const center = `${url.protocol}//${url.host}`;
    // 脚本体独立文件维护（转义地狱解睟），仅替换 __CENTER__ 占位符
    try {
      const raw = readFileSync(pathResolve(import.meta.dir, "../../runner-client/setup.sh"), "utf8");
      return new Response(raw.replaceAll("__CENTER__", center), {
        headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" },
      });
    } catch {
      return Response.json({ error: "setup.sh 源文件缺失（kernel 部署不完整）" }, { status: 500 });
    }
  },

  // ── 桌面客户端（Pi Desk）升级链路：版本清单 + 包下载 ──
  // manifest 由发布流程落盘 dist/client/manifest.json（版本号+各平台包名+更新说明），包文件同目录。
  // C-2：客户端启动时拉 manifest 比对 version，有新版提示去下载。
  "GET /client/manifest": () => {
    try {
      const m = readFileSync(pathResolve(import.meta.dir, "../../dist/client/manifest.json"), "utf8");
      return new Response(m, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    } catch {
      return Response.json({ error: "尚未发布任何客户端版本" }, { status: 404 });
    }
  },

  "GET /client/download/:file": (req: Request) => {
    const file = new URL(req.url).pathname.split("/").pop() ?? "";
    if (!/^[A-Za-z0-9._-]+$/.test(file) || file.includes("..")) return Response.json({ error: "非法文件名" }, { status: 400 });
    try {
      const bin = readFileSync(pathResolve(import.meta.dir, "../../dist/client", file));
      return new Response(new Uint8Array(bin), {
        headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${file}"` },
      });
    } catch {
      return Response.json({ error: "文件不存在" }, { status: 404 });
    }
  },
});
