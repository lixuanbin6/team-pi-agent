// runner-protocol.ts — Pi Desk 自有的 runner 协议实现（P-1 纯粹化：register/poll/result 自己实现，
//   断开对服务端侧 runner-client/agent.ts 的 import——客户端一等公民）。
//   协议契约：POST /runner/register {name,capabilities} → {runnerId,token}；
//   POST /runner/poll {runnerId,capabilities} + Bearer → {calls:[{callId,tool,args}]}（poll 即心跳，能力随心跳同步）；
//   POST /runner/result {runnerId,callId,ok,result?,error?,tool?,ticketId?,stage?,summary?} → {ok}。
import { readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { executeTool, type AgentEnv, type ExecOutcome, CORE_CAPABILITIES, probeCapabilities } from "./tools";

export interface RunnerIdentity { runnerId: string; token: string }
interface RunnerState { centerUrl: string; runnerId: string; token: string; name: string; savedAt: number }

const STATE_FILE = join(homedir(), ".pi", "runner-agent.json");

function loadState(): RunnerState | null {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    if (raw && typeof raw.runnerId === "string" && typeof raw.token === "string" && typeof raw.centerUrl === "string") return raw;
    return null;
  } catch { return null; }
}
function saveState(s: RunnerState): void {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  try { chmodSync(tmp, 0o600); } catch { /* 不阻断 */ }
  renameSync(tmp, STATE_FILE);
}

async function apiPost(fetchImpl: typeof fetch, center: string, path: string, body: unknown, token?: string): Promise<{ status: number; json: any }> {
  const res = await fetchImpl(`${center}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* 非 JSON 响应 */ }
  return { status: res.status, json };
}

/** 注册（或凭 401 触发重注册换 token）。身份状态存本机（同中心+同名才复用）。 */
export async function registerRunner(
  fetchImpl: typeof fetch, centerUrl: string, env: AgentEnv, opts: { name: string; force?: boolean },
): Promise<RunnerIdentity> {
  const saved = loadState();
  if (!opts.force && saved && saved.centerUrl === centerUrl && saved.name === opts.name) {
    return { runnerId: saved.runnerId, token: saved.token }; // 复用身份；失效由首个 401 触发重注册（force 时强制换新）
  }
  const capabilities = [...CORE_CAPABILITIES, ...probeCapabilities().filter((c) => !CORE_CAPABILITIES.includes(c))];
  const { status, json } = await apiPost(fetchImpl, centerUrl, "/runner/register", {
    name: opts.name, capabilities,
  }, env.AGENT_RUNNER_OPERATOR_TOKEN);
  if (status !== 200 || !json?.runnerId || !json?.token) {
    throw new Error(`注册失败（HTTP ${status}）：${json?.error ?? "无响应体"}`);
  }
  saveState({ centerUrl, runnerId: String(json.runnerId), token: String(json.token), name: opts.name, savedAt: Date.now() });
  return { runnerId: String(json.runnerId), token: String(json.token) };
}

export interface TaskPackageHandler {
  (args: Record<string, unknown>): Promise<{ ok: boolean; result?: string; error?: string }>;
}

export interface RunRunnerOpts {
  env: AgentEnv;
  fetchImpl?: typeof fetch;
  shouldStop?: () => boolean;
  onRegistered?: (id: RunnerIdentity) => void;
  onPollError?: (msg: string) => void;
  /** 任务包（工单开发回合）→ 桌面本地 agent 循环 */
  onTaskPackage?: TaskPackageHandler;
}

/**
 * 执行器主循环（Pi Desk 自有实现）：注册 → poll（心跳+能力同步+领任务）→ 执行 → result 回传。
 * - 401 → 重注册换 token（同名 runnerId 稳定）
 * - poll 间隔 env.AGENT_RUNNER_POLL_MS（桌面交互场景 5000ms 由 config 注入）
 * - task-package 调用走 onTaskPackage（桌面注入本地循环）；工具调用走本文件 executeTool
 */
export async function runRunner(opts: RunRunnerOpts): Promise<void> {
  const { env } = opts;
  const doFetch = opts.fetchImpl ?? fetch;
  const centerUrl = String(env.TEAM_PI_CENTER_URL ?? "").trim().replace(/\/+$/, "");
  if (!centerUrl) throw new Error("缺少 TEAM_PI_CENTER_URL");
  const name = String(env.AGENT_RUNNER_NAME ?? "pi-desk").trim() || "pi-desk";
  const pollMs = Math.max(Number(env.AGENT_RUNNER_POLL_MS) || 30_000, 2_000);
  const capabilities = probeCapabilities();
  console.log(`[pi-desk] 执行器自检：${capabilities.join(", ")}`);

  let identity = await registerRunner(doFetch, centerUrl, env, { name });
  console.log(`[pi-desk] runner 注册/复用 id=${identity.runnerId}（poll 间隔 ${pollMs}ms）`);
  opts.onRegistered?.(identity);
  let reRegister = async () => {
    // 401 = 本机保存的 token 失效（中心重启/记录清除）→ 强制重新注册换新 token
    console.log("[pi-desk] token 失效 → 强制重注册");
    identity = await registerRunner(doFetch, centerUrl, env, { name, force: true });
    opts.onRegistered?.(identity);
  };

  while (!opts.shouldStop?.()) {
    let res: { status: number; json: any };
    try {
      res = await apiPost(doFetch, centerUrl, "/runner/poll", { runnerId: identity.runnerId, capabilities }, identity.token);
    } catch (e) {
      opts.onPollError?.((e as Error).message);
      await new Promise((r) => setTimeout(r, 10_000));
      continue;
    }
    if (res.status === 401) {
      console.log("[pi-desk] poll 401 → 重注册");
      await reRegister();
      continue;
    }
    if (res.status !== 200) {
      console.log(`[pi-desk] poll 异常 ${res.status}: ${res.json?.error ?? ""}（10s 后重试）`);
      await new Promise((r) => setTimeout(r, 10_000));
      continue;
    }
    const calls: { callId: string; tool: string; args?: unknown }[] = res.json?.calls ?? [];
    for (const call of calls) {
      const args = (call.args && typeof call.args === "object" ? call.args : {}) as Record<string, unknown>;
      let outcome: ExecOutcome;
      let meta: Record<string, unknown> = {};
      try {
        if (call.tool === "task-package" && opts.onTaskPackage) {
          const r = await opts.onTaskPackage(args);
          outcome = r.ok ? { ok: true, result: r.result } : { ok: false, error: r.error };
          meta = { tool: "task-package", ticketId: String(args.ticketId ?? ""), stage: String(args.stage ?? "developing"), instruction: String(args.instruction ?? ""), ...(r.ok ? { summary: r.result } : {}) };
        } else if (call.tool === "task-package") {
          outcome = { ok: false, error: "本执行器不支持任务包" };
        } else {
          outcome = await executeTool(call.tool, args, env);
        }
      } catch (e) {
        outcome = { ok: false, error: `执行异常：${(e as Error).message}` };
      }
      // 回传（失败也回传——中心空等更糟）；meta 供中心落工单台账
      await apiPost(doFetch, centerUrl, "/runner/result", {
        runnerId: identity.runnerId, callId: call.callId,
        ok: outcome.ok,
        ...(outcome.result !== undefined ? { result: outcome.result } : {}),
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        ...(outcome.truncated ? { truncated: true } : {}),
        ...meta,
      }, identity.token).catch(() => undefined);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
