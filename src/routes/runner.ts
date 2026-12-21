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
//   GET  /runner/install.sh          公开分发：一键安装脚本（装 bun→下载 agent.ts→生成 start.sh）
//                                    （runner/install.sh 豁免 operator 闸：新终端零凭据 bootstrap 的前提；
//                                     脚本本身无凭据，token 由使用者在启动时 export——泄露面仅为公开代码与端点地址）
// revoke 仅 hub 层 API（改 runners.json 或后续管理面接入）。
import { readFileSync } from "node:fs";
import { resolve as pathResolve } from "node:path";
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

  "GET /runner/install.sh": (req: Request) => {
    const url = new URL(req.url);
    const center = `${url.protocol}//${url.host}`;
    // bash 脚本里 $ 全部由安装环境展开；TS 侧仅注入 center 地址。heredoc 用引号定界防提前展开。
    const script = `#!/usr/bin/env bash
# team-pi runner-agent 一键安装（macOS / Linux）
# 用法：curl -fsSL ${center}/runner/install.sh | bash
# 启动：export 三条 env 后运行 ~/.pi-runner/start.sh（见脚本末尾输出）
set -e
CENTER=\"\${TEAM_PI_CENTER_URL:-${center}}\"
NAME=\"\${AGENT_RUNNER_NAME:-$(hostname -s 2>/dev/null || echo my-runner)}\"
export PATH=\"$HOME/.bun/bin:$PATH\"\nif ! command -v bun >/dev/null 2>&1; then
  echo \"① 安装 bun 运行时...\"\n  curl -fsSL https://bun.sh/install | bash
fi
if ! command -v bun >/dev/null 2>&1; then
  echo \"❌ bun 安装后仍不可用（PATH 未生效？重开终端再试）\" >&2\n  exit 1
fi
echo \"② 下载 runner-agent（零依赖单文件）...\"\nmkdir -p \"$HOME/.pi-runner\"\ncurl -fsSL \"$CENTER/runner/download/agent.ts\" -o \"$HOME/.pi-runner/agent.ts\"
echo \"③ 生成启动脚本 $HOME/.pi-runner/start.sh\"\ncat > \"$HOME/.pi-runner/start.sh\" <<'EOS'
#!/usr/bin/env bash
export PATH=\"$HOME/.bun/bin:$PATH\"\n: \"\${TEAM_PI_CENTER_URL:?请先 export TEAM_PI_CENTER_URL=<中心地址>}\"\n: \"\${AGENT_RUNNER_NAME:?请先 export AGENT_RUNNER_NAME=<起个名字>}\"\n: \"\${AGENT_RUNNER_OPERATOR_TOKEN:?请先 export AGENT_RUNNER_OPERATOR_TOKEN=<你的token>}\"\nexec bun \"$HOME/.pi-runner/agent.ts\"
EOS
chmod +x \"$HOME/.pi-runner/start.sh\"\necho
echo \"✅ 安装完成。启动：\"\necho \"  export TEAM_PI_CENTER_URL=$CENTER\"\necho \"  export AGENT_RUNNER_NAME=$NAME\"\necho \"  export AGENT_RUNNER_OPERATOR_TOKEN=<你的token>\"\necho \"  ~/.pi-runner/start.sh\"
`;
    return new Response(script, {
      headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" },
    });
  },
});
