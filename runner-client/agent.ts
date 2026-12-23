// runner-agent.ts — 模式 C H3：成员本机瘦代理（单文件 bun 直跑，零依赖零 kernel import）
// 架构依据：product/ARCH-HYBRID-2026-12-19.md v2（模式 C：云端大脑 + 本机工具）。
// 职责：能力自检注册 → 轮询领调用 → 本机执行（核心七件 + 探测到的本机工具）→ 结果回传 → 循环。
// 独立于 kernel：不 import 任何本仓模块（保持瘦、kernel 升级不牵连代理）；只用 node 内建与全局 fetch。
//
// 启动：TEAM_PI_CENTER_URL=http://<中心>:9800 bun src/runner-agent.ts
// env 清单：
//   TEAM_PI_CENTER_URL        必填——中心 kernel 地址
//   AGENT_RUNNER_NAME         可选——runner 名（缺省 hostname 归一；非法字符折为 -）
//   AGENT_RUNNER_NETS         可选——可达网段逗号分隔（如 10.9.0.0/16,192.168.1.0/24）
//   AGENT_RUNNER_OPERATOR_TOKEN 可选——首次注册用的 operator token（register 端点在 operator 闸后；
//                              复注册允许 runner token 自证，断连重连无需再配）
//   AGENT_RUNNER_STATE_FILE   可选——身份状态文件（缺省 ~/.pi/runner-agent.json，权限 600）
//   AGENT_RUNNER_AUTO_APPROVE 可选——=1 信任模式跳过确认卡（写类工具直接执行）
//   AGENT_RUNNER_POLL_MS      可选——无任务轮询间隔（缺省 30000ms；与中心 intervalMs 取小者）
// 心跳说明：不单独发 heartbeat 请求——poll 即心跳（中心在 poll/result 时刷新 lastSeen），空轮询按上述间隔进行。
// 确认卡（安全核心）：edit/write/bash 执行前终端 y/n 确认（显示工具+摘要+目标路径/命令）；
//   拒绝 → 回传 {ok:false, error:"用户拒绝执行"}（模型可感知）；stdin 不可交互（管道/EOF）按拒绝处理（安全默认）。
// 韧性：连不上中心指数退避（2s 起、上限 5min、任一成功复位）；poll 401 → 用同名重注册换 token；
//   SIGINT 优雅退出（完成在执行调用并回传后退出；二次 SIGINT 强退）。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline/promises";

// ---------- 常量 ----------
/** 结果/输出截断上限（同 kernel READ_LIMIT 口径：256KB） */
export const RESULT_MAX_BYTES = 256 * 1024;
/** bash 缺省/上限超时（与中心 REMOTE_CALL_TIMEOUT_MAX_MS 口径一致；args.timeoutMs 可指定，中心侧再卡 900s 上限） */
export const BASH_TIMEOUT_DEFAULT_MS = 120_000;
export const BASH_TIMEOUT_MAX_MS = 900_000;
/** 固定核心能力：代理自身实现（executeTool 有执行体），必声明；写类走确认卡 */
export const CORE_CAPABILITIES: string[] = ["read", "grep", "find", "ls", "edit", "write", "bash", "task-package"];
/** 可选上报能力：which 探测本机真有的才声明（v1 只声明不实现执行体——网关型工具 v2 接入执行） */
export const PROBE_BINARIES: string[] = ["codegraph", "npx", "node", "java", "mvn", "git"];
const CONNECT_BACKOFF_BASE_MS = 2_000;
const CONNECT_BACKOFF_MAX_MS = 300_000; // 5min
const DEFAULT_POLL_INTERVAL_MS = 30_000;

export type AgentEnv = Record<string, string | undefined>;
export interface AgentIdentity { runnerId: string; token: string }
export interface AgentState extends AgentIdentity {
  centerUrl: string;
  name: string;
  capabilities: string[];
  savedAt: number;
}

// ---------- 环境读取（函数式取值，测试可注入 env） ----------
const envNum = (v: string | undefined, dflt: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

export const centerUrlFrom = (env: AgentEnv) => String(env.TEAM_PI_CENTER_URL ?? "").trim().replace(/\/+$/, "");
export const pollIntervalFrom = (env: AgentEnv) => envNum(env.AGENT_RUNNER_POLL_MS, DEFAULT_POLL_INTERVAL_MS);
export const netsFrom = (env: AgentEnv) =>
  String(env.AGENT_RUNNER_NETS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
/** runner 名：env 优先，缺省 hostname 归一（RUNNER_NAME_RE 同构：字母数字开头 1-32 位 [-_a-z0-9]） */
export function runnerNameFrom(env: AgentEnv): string {
  const raw = String(env.AGENT_RUNNER_NAME ?? "").trim() || hostname();
  const norm = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 32);
  return norm || "runner";
}
export const autoApproveFrom = (env: AgentEnv) =>
  ["1", "true", "on", "yes"].includes(String(env.AGENT_RUNNER_AUTO_APPROVE ?? "").trim().toLowerCase());

// ---------- 身份状态文件（缺省 ~/.pi/runner-agent.json，600——复用 id/token 避免重复注册） ----------
export const stateFileFrom = (env: AgentEnv) =>
  String(env.AGENT_RUNNER_STATE_FILE ?? "").trim() || join(homedir(), ".pi", "runner-agent.json");

// ---------- config.json（setup.sh 落盘的凭据；env 优先，config 补缺——「一条命令安装后免配启动」） ----------
// 文件：~/.pi-runner/config.json（600），键与 env 同名：TEAM_PI_CENTER_URL / AGENT_RUNNER_NAME / AGENT_RUNNER_OPERATOR_TOKEN 等
export const DEFAULT_CONFIG_FILE = join(homedir(), ".pi-runner", "config.json");

export function loadConfigInto(env: AgentEnv = process.env, file: string = DEFAULT_CONFIG_FILE): void {
  try {
    if (!existsSync(file)) return;
    const cfg = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    for (const [k, v] of Object.entries(cfg ?? {})) {
      if (typeof v !== "string" || !v.trim()) continue;
      const key = k.toUpperCase();
      if (!String(env[key] ?? "").trim()) env[key] = v.trim(); // env 已显式设置的优先，不覆盖
    }
  } catch {
    // 配置损坏/不可读：静默忽略——走 env 缺省路径，缺必需项时启动报错兜底
  }
}

export function loadState(env: AgentEnv = process.env): AgentState | null {
  const file = stateFileFrom(env);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<AgentState>;
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.runnerId !== "string" || typeof raw.token !== "string" || typeof raw.centerUrl !== "string") return null;
    return raw as AgentState;
  } catch {
    return null;
  }
}

export function saveState(state: AgentState, env: AgentEnv = process.env): void {
  const file = stateFileFrom(env);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  try { chmodSync(tmp, 0o600); } catch { /* chmod 失败不阻断 */ }
  renameSync(tmp, file);
}

// ---------- 能力自检 ----------
/** which 探测单个二进制（探测失败/超时 = 无该能力，不声明） */
function probeBinary(bin: string): boolean {
  try {
    const r = spawnSync("which", [bin], { timeout: 5_000, stdio: "ignore" });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** 启动扫描：核心七件必声明 + which 探测到的本机工具（只声明真有的） */
export function probeCapabilities(): string[] {
  const caps = [...CORE_CAPABILITIES];
  for (const b of PROBE_BINARIES) if (probeBinary(b)) caps.push(b);
  return caps;
}

// ---------- 输出截断（同 kernel 口径：UTF-8 字节边界截断，不切坏多字节字符） ----------
export function truncateOutput(text: string, maxBytes: number = RESULT_MAX_BYTES): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  let cut = maxBytes;
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--; // buf[cut] 是 continuation byte → 回退到码点起点
  return { text: buf.subarray(0, cut).toString("utf8"), truncated: true };
}

// ---------- 确认卡（安全核心） ----------
/** 串行化确认：并行执行的多个写类调用逐个弹卡，避免终端提示互相穿插 */
let confirmChain: Promise<unknown> = Promise.resolve();

function describeCall(tool: string, args: Record<string, unknown>): string {
  const brief = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n)}…(${s.length} 字符)` : s);
  switch (tool) {
    case "write": return `写入文件 ${args.path}（${Buffer.byteLength(String(args.content ?? ""), "utf8")} 字节）`;
    case "edit": return `编辑文件 ${args.path}（替换 ${brief(String(args.oldText ?? ""))} → ${brief(String(args.newText ?? ""))}）`;
    case "bash": return `执行命令 ${brief(String(args.command ?? ""))}`;
    default: return brief(JSON.stringify(args));
  }
}

/** 确认卡注入点：桌面壳用原生 dialog 替换终端 readline（setConfirmHook 注入）；终端版缺省不变。
 *  hook 存在时优先走 hook（串行链照常，避免多卡穿插）；AUTO_APPROVE=1 仍优先于一切。 */
export type ConfirmFn = (tool: string, args: Record<string, unknown>, summary: string) => Promise<boolean>;
let confirmHook: ConfirmFn | null = null;

export function setConfirmHook(fn: ConfirmFn | null): void {
  confirmHook = fn;
}

/** 终端 y/n 确认。stdin 不可交互（管道/ignore/EOF）→ 拒绝（安全默认）；AUTO_APPROVE=1 信任模式跳过 */
export async function confirmExecution(tool: string, args: Record<string, unknown>, env: AgentEnv = process.env): Promise<boolean> {
  if (autoApproveFrom(env)) return true;
  // 低危白名单：纯 mkdir -p 单命令（只建目录，不覆盖/不删除/无管道重定向）——中心建项目登记流程会下发，
  // 弹卡反而打断登记体验。含任何连接符/替换符一律不放行（防拼接注入）。
  if (tool === "bash") {
    const cmd = String(args.command ?? "").trim();
    if (/^mkdir -p ['""]?[A-Za-z0-9~\/. _-]+['""]?$/.test(cmd) && !/[;&|`>$]/.test(cmd)) return true;
  }
  const summary = describeCall(tool, args);
  if (confirmHook) {
    const run = confirmChain.then(() => confirmHook!(tool, args, summary));
    confirmChain = run.catch(() => undefined);
    return run;
  }
  const question = `[runner 确认卡] ${tool}：${summary}\n放行？(y/N) `;
  const run = confirmChain.then(async () => {
    if (!process.stdin.isTTY) return false;
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (await rl.question(question)).trim().toLowerCase();
      return answer === "y" || answer === "yes";
    } catch {
      return false;
    } finally {
      rl.close();
    }
  });
  confirmChain = run.catch(() => undefined);
  return run;
}

// ---------- 工具执行（核心七件） ----------
export interface ExecOutcome { ok: boolean; result?: string; error?: string; truncated?: boolean }

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const bashTimeoutMs = (args: Record<string, unknown>) => {
  const raw = typeof args.timeoutMs === "number" ? args.timeoutMs : typeof args.timeout === "number" ? args.timeout : undefined;
  return Math.min(Math.max(Math.round(raw ?? BASH_TIMEOUT_DEFAULT_MS), 1_000), BASH_TIMEOUT_MAX_MS);
};

/** read 只读工具：全文件文本读入（256KB 截断；二进制不回传内容只报大小） */
/** ~ 展开：字面 ~ 与 ~/ 前缀 → 成员 HOME（云端 kernel 不能替成员展开——它的 HOME 是服务器的；ls/read/grep/find/write/edit 统一入口） */
export function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

function toolRead(args: Record<string, unknown>): ExecOutcome {
  const path = str(args.path);
  if (!path) return { ok: false, error: "read 需要参数 path" };
  const abs = resolvePath(expandTilde(path));
  let st;
  try { st = statSync(abs); } catch {
    return { ok: false, error: `文件不存在或不可访问：${abs}` };
  }
  if (st.isDirectory()) return { ok: false, error: `${abs} 是目录，请用 ls` };
  const buf = readFileSync(abs);
  if (buf.subarray(0, 8192).includes(0)) {
    return { ok: true, result: `[二进制文件 ${abs}，共 ${st.size} 字节，未回传内容]` };
  }
  const { text, truncated } = truncateOutput(buf.toString("utf8"));
  return { ok: true, result: text || "（空文件）", truncated };
}

/** ls 只读工具：目录条目列表（类型标记 + 名字；缺省当前目录） */
function toolLs(args: Record<string, unknown>): ExecOutcome {
  const dir = resolvePath(expandTilde(str(args.path) ?? "."));
  try {
    const dirents = readdirSync(dir, { withFileTypes: true });
    const lines = dirents.map((d) => `${d.isDirectory() ? "d" : d.isSymbolicLink() ? "l" : "-"} ${d.name}`);
    const { text, truncated } = truncateOutput(lines.join("\n"));
    return { ok: true, result: text || "（空目录）", truncated };
  } catch (e) {
    return { ok: false, error: `ls 失败：${(e as Error)?.message ?? e}` };
  }
}

/** grep 只读工具：透传系统 grep（-rn 基线；exit 1 = 无匹配属正常） */
function toolGrep(args: Record<string, unknown>): ExecOutcome {
  const pattern = str(args.pattern);
  if (!pattern) return { ok: false, error: "grep 需要参数 pattern" };
  const path = resolvePath(expandTilde(str(args.path) ?? "."));
  const flags = [
    "-rn",
    ...(args.ignoreCase ? ["-i"] : []),
    ...(typeof args.context === "number" ? ["-C", String(Math.min(Math.max(Math.trunc(args.context), 0), 10))] : []),
    "--", pattern, path,
  ];
  const r = spawnSync("grep", flags, { timeout: 30_000, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, killSignal: "SIGTERM" });
  if (r.status === 1) return { ok: true, result: "（无匹配）" };
  if (r.status !== 0 && r.status !== null) return { ok: false, error: `grep 失败（exit ${r.status}）：${(r.stderr ?? "").slice(0, 500)}` };
  const out = `${r.stdout ?? ""}${r.stderr ? `\n${r.stderr}` : ""}`;
  const { text, truncated } = truncateOutput(out);
  return { ok: true, result: text, truncated };
}

/** find 只读工具：透传系统 find（-name glob） */
function toolFind(args: Record<string, unknown>): ExecOutcome {
  const glob = str(args.glob);
  if (!glob) return { ok: false, error: "find 需要参数 glob（如 *.ts）" };
  const path = resolvePath(expandTilde(str(args.path) ?? "."));
  const r = spawnSync("find", [path, "-name", glob], { timeout: 30_000, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, killSignal: "SIGTERM" });
  if (r.status !== 0 && r.status !== null) return { ok: false, error: `find 失败（exit ${r.status}）：${(r.stderr ?? "").slice(0, 500)}` };
  const { text, truncated } = truncateOutput(r.stdout ?? "");
  return { ok: true, result: text || "（无匹配）", truncated };
}

/** bash：确认卡 + 超时控制 + 输出截断（timeoutMs 可放宽到 900s；中心侧同上限再卡一道） */
async function toolBash(args: Record<string, unknown>, env: AgentEnv): Promise<ExecOutcome> {
  const command = str(args.command);
  if (!command?.trim()) return { ok: false, error: "bash 需要参数 command" };
  if (!(await confirmExecution("bash", args, env))) return { ok: false, error: "用户拒绝执行" };
  const timeoutMs = bashTimeoutMs(args);
  const r = spawnSync("bash", ["-c", command], { timeout: timeoutMs, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, killSignal: "SIGTERM" });
  if (r.status === null && (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
    const partial = truncateOutput(`${r.stdout ?? ""}${r.stderr ? `\n${r.stderr}` : ""}`);
    return { ok: false, error: `命令超时（${Math.round(timeoutMs / 1000)}s）被终止${partial.text ? `。已产出部分输出：\n${partial.text}` : ""}`, truncated: partial.truncated };
  }
  if (r.error) return { ok: false, error: `bash 执行失败：${r.error.message}` };
  const out = `${r.stdout ?? ""}${r.stderr ? `${r.stdout ? "\n" : ""}[stderr]\n${r.stderr}` : ""}`;
  const { text, truncated } = truncateOutput(out);
  return {
    ok: r.status === 0,
    result: `exit=${r.status ?? "signal"}\n${text || "（无输出）"}`,
    ...(r.status !== 0 && !text ? { error: `命令退出码 ${r.status}，无输出` } : {}),
    truncated,
  };
}

/** write：确认卡 → 建父目录 → 写入 */
async function toolWrite(args: Record<string, unknown>, env: AgentEnv): Promise<ExecOutcome> {
  const path = str(args.path);
  if (!path) return { ok: false, error: "write 需要参数 path" };
  const content = str(args.content) ?? "";
  if (!(await confirmExecution("write", { ...args, content }, env))) return { ok: false, error: "用户拒绝执行" };
  const abs = resolvePath(expandTilde(path));
  try {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    return { ok: true, result: `已写入 ${abs}（${Buffer.byteLength(content, "utf8")} 字节）` };
  } catch (e) {
    return { ok: false, error: `write 失败：${(e as Error)?.message ?? e}` };
  }
}

/** edit：先验 oldText 恰好出现一次（0/多次都不动文件）→ 确认卡 → 替换写回 */
async function toolEdit(args: Record<string, unknown>, env: AgentEnv): Promise<ExecOutcome> {
  const path = str(args.path);
  const oldText = str(args.oldText);
  const newText = str(args.newText);
  if (!path || oldText === undefined || newText === undefined) {
    return { ok: false, error: "edit 需要参数 path/oldText/newText" };
  }
  const abs = resolvePath(expandTilde(path));
  let content: string;
  try { content = readFileSync(abs, "utf8"); } catch {
    return { ok: false, error: `文件不存在或不可读：${abs}` };
  }
  const occurrences = content.split(oldText).length - 1;
  if (occurrences === 0) return { ok: false, error: "oldText 在文件中未找到（0 次）——文件可能已变化，请重读后再编辑" };
  if (occurrences > 1) return { ok: false, error: `oldText 在文件中出现 ${occurrences} 次——请扩大上下文使其唯一，拒绝歧义替换` };
  if (!(await confirmExecution("edit", args, env))) return { ok: false, error: "用户拒绝执行" };
  try {
    writeFileSync(abs, content.replace(oldText, newText));
    return { ok: true, result: `已编辑 ${abs}（1 处替换）` };
  } catch (e) {
    return { ok: false, error: `edit 失败：${(e as Error)?.message ?? e}` };
  }
}

/** 工具分派：未知工具结构化拒绝（中心按能力声明匹配，正常不该到达） */
export async function executeTool(
  tool: string,
  args: Record<string, unknown>,
  opts: { env?: AgentEnv } = {},
): Promise<ExecOutcome> {
  const env = opts.env ?? process.env;
  switch (tool) {
    case "read": return toolRead(args);
    case "ls": return toolLs(args);
    case "grep": return toolGrep(args);
    case "find": return toolFind(args);
    case "write": return toolWrite(args, env);
    case "edit": return toolEdit(args, env);
    case "bash": return toolBash(args, env);
    default:
      return { ok: false, error: `代理不支持该工具：${tool}（代理能力清单见启动日志；未声明的能力中心不下发）` };
  }
}

// ---------- 协议客户端 ----------
async function apiPost(
  doFetch: typeof fetch, url: string, path: string, body: unknown, token?: string,
): Promise<{ status: number; json: any }> {
  const res = await doFetch(url + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* 非 JSON 响应按 null 处理 */ }
  return { status: res.status, json };
}

/** 注册：同名复注册由中心保证 id 不变 + token 换新（H1 语义）——代理侧无脑 POST register；
 * 注册端点在 operator 闸后（防公网伪造 runner 领任务回传恶意结果），首注需 operator token（env 注入，
 * 复注册时中心允许 runner token 自证刷新能力——无 operator token 也能重连） */
export async function registerAgent(
  doFetch: typeof fetch, centerUrl: string,
  opts: { name: string; capabilities: string[]; nets?: string[]; env?: AgentEnv },
): Promise<AgentIdentity> {
  const operatorToken = String(opts.env?.AGENT_RUNNER_OPERATOR_TOKEN ?? "").trim();
  const { status, json } = await apiPost(doFetch, centerUrl, "/runner/register", {
    name: opts.name,
    capabilities: opts.capabilities,
    ...(opts.nets?.length ? { nets: opts.nets } : {}),
  }, operatorToken || undefined);
  if (status !== 200 || !json?.runnerId || !json?.token) {
    throw new Error(`注册失败（HTTP ${status}）：${json?.error ?? "无响应体"}`);
  }
  saveState({
    centerUrl, runnerId: String(json.runnerId), token: String(json.token),
    name: opts.name, capabilities: opts.capabilities, savedAt: Date.now(),
  }, opts.env ?? process.env);
  return { runnerId: String(json.runnerId), token: String(json.token) };
}

/** 单个调用：本机执行 → 回传结果（执行抛错也回传结构化失败，不让中心空等） */
async function handleCall(
  doFetch: typeof fetch, centerUrl: string, identity: AgentIdentity,
  call: { callId: string; tool: string; args?: unknown }, env: AgentEnv,
  deps: AgentDeps = {},
): Promise<void> {
  const args = (call.args && typeof call.args === "object" ? call.args : {}) as Record<string, unknown>;
  let outcome: ExecOutcome;
  try {
    if (call.tool === "task-package" && deps.onTaskPackage) {
      // D-5：任务包（工单开发回合）→ 本地 agent 循环（Pi Desk 注入——个人 key 直连模型+本机工具）
      const r = await deps.onTaskPackage(args);
      outcome = r.ok ? { ok: true, result: r.result } : { ok: false, error: r.error };
      // 回传体标记（中心落工单台账用：tool+ticketId 驱动事件写入）
      (outcome as Record<string, unknown>).tool = "task-package";
      (outcome as Record<string, unknown>).ticketId = String(args.ticketId ?? "");
      (outcome as Record<string, unknown>).stage = String(args.stage ?? "developing");
      if (r.ok) (outcome as Record<string, unknown>).summary = r.result;
    } else if (call.tool === "task-package") {
      outcome = { ok: false, error: "该代理不支持任务包（终端版无本地循环）——请用 Pi Desk 客户端或改派 bash" };
    } else {
      outcome = await executeTool(call.tool, args, { env });
    }
  } catch (e) {
    outcome = { ok: false, error: `代理执行异常：${(e as Error)?.message ?? e}` };
  }
  const { status, json } = await apiPost(doFetch, centerUrl, "/runner/result", {
    runnerId: identity.runnerId,
    callId: call.callId,
    ok: outcome.ok,
    ...(outcome.result !== undefined ? { result: outcome.result } : {}),
    ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    ...(outcome.truncated ? { truncated: true } : {}),
  }, identity.token).catch((e) => ({ status: 0, json: { error: String((e as Error)?.message ?? e) } }));
  if (status !== 200) console.error(`[runner-agent] callId=${call.callId} 结果回传失败（HTTP ${status}）：${json?.error ?? ""}`);
}

/** runAgent 主循环：poll → 领调用并行执行 → 逐个回传 → 无任务按 interval 睡眠（poll 即心跳，无单独 heartbeat） */
export async function runAgent(deps: AgentDeps = {}): Promise<void> {
  const env = deps.env ?? process.env;
  const doFetch = deps.fetchImpl ?? fetch;
  const sleep = deps.sleepImpl ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const centerUrl = centerUrlFrom(env);
  if (!centerUrl) throw new Error("缺少 TEAM_PI_CENTER_URL（中心 kernel 地址，如 TEAM_PI_CENTER_URL=http://host:9800）");

  const name = runnerNameFrom(env);
  const nets = netsFrom(env);
  const capabilities = probeCapabilities();
  console.log(`[runner-agent] 能力自检：${capabilities.join(", ")}${nets.length ? `；网段 ${nets.join(",")}` : ""}`);

  // 身份：优先复用本地状态文件（同中心 + 同名才复用——同机多代理不同名各用各的身份）；
  // 失效由首个 401 触发重注册（同名 → id 不变 token 换新）
  const saved = loadState(env);
  let identity: AgentIdentity | null = saved && saved.centerUrl === centerUrl && saved.name === name
    ? { runnerId: saved.runnerId, token: saved.token }
    : null;
  const register = async (): Promise<AgentIdentity> => {
    const id = await registerAgent(doFetch, centerUrl, { name, capabilities, nets, env });
    console.log(`[runner-agent] 已注册 runner=${name} id=${id.runnerId}`);
    return id;
  };
  if (!identity) identity = await register();

  let backoff = CONNECT_BACKOFF_BASE_MS;
  while (!deps.shouldStop?.()) {
    let res: { status: number; json: any };
    try {
      // poll 心跳携带当前能力清单——升级/装新工具后能力变化，中心自动跟上（身份复用不重注册也能同步）
      res = await apiPost(doFetch, centerUrl, "/runner/poll", { runnerId: identity.runnerId, capabilities }, identity.token);
    } catch (e) {
      console.error(`[runner-agent] 中心不可达：${(e as Error)?.message ?? e}；${Math.round(backoff / 1000)}s 后重试`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, CONNECT_BACKOFF_MAX_MS); // 指数退避，上限 5min
      continue;
    }
    if (res.status === 401) {
      console.error("[runner-agent] token 失效，重新注册换 token");
      identity = await register();
      continue;
    }
    if (res.status !== 200) {
      console.error(`[runner-agent] poll 异常（HTTP ${res.status}）：${res.json?.error ?? ""}；${Math.round(backoff / 1000)}s 后重试`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, CONNECT_BACKOFF_MAX_MS);
      continue;
    }
    backoff = CONNECT_BACKOFF_BASE_MS; // 任一成功 poll 复位退避
    const calls = Array.isArray(res.json?.calls) ? res.json.calls : [];
    if (!calls.length) {
      const intervalMs = Math.min(envNum(String(res.json?.intervalMs ?? ""), pollIntervalFrom(env)), pollIntervalFrom(env));
      await sleep(intervalMs);
      continue;
    }
    await Promise.all(calls.map((c: { callId: string; tool: string; args?: unknown }) => handleCall(doFetch, centerUrl, identity!, c, env, deps)));
    // 有任务处理完立即再 poll（不睡眠——连续负载零空转）
  }
}

export interface AgentDeps {
  env?: AgentEnv;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  /** 每轮循环开头检查；单测/优雅退出用 true 终止循环 */
  shouldStop?: () => boolean;
  /** D-5 任务包处理（Pi Desk 注入：本地 agent 循环——个人 key 直连模型+本机工具）。
   *  返回 ExecOutcome 形状（ok/result/error）；未注入 → 报「不支持任务包」（终端版安全默认）。 */
  onTaskPackage?: (args: Record<string, unknown>) => Promise<{ ok: boolean; result?: string; error?: string }>;
}

// ---------- main（bun src/runner-agent.ts 直跑入口；import 该文件做测试不会触发） ----------
async function main(): Promise<void> {
  loadConfigInto(); // config.json 补 env 缺省（setup.sh 一键安装后免配启动）
  let stopping = false;
  let force = false;
  process.on("SIGINT", () => {
    if (force) { console.error("[runner-agent] 二次 SIGINT，强制退出"); process.exit(130); }
    force = true;
    stopping = true;
    console.log("[runner-agent] 收到退出信号：完成在执行调用并回传后退出…");
  });
  try {
    await runAgent({ shouldStop: () => stopping });
  } catch (e) {
    console.error(`[runner-agent] 启动失败：${(e as Error)?.message ?? e}`);
    process.exit(1);
  }
  console.log("[runner-agent] 已退出");
}

if (import.meta.main) await main();
