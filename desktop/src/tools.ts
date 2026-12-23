// tools.ts — Pi Desk 自有本机工具执行器（P-1 纯粹化：与服务端 runner-client 代码彻底分离）。
//   职责：7 个本机工具的执行体 + ~ 展开 + 确认卡 hook + 输出截断。
//   与 runner-client/agent.ts 的关系：协议兼容、实现独立（客户端一等公民，不再 import 服务端侧代码）。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";

export type AgentEnv = Record<string, string | undefined>;
export interface ExecOutcome { ok: boolean; result?: string; error?: string; truncated?: boolean }

export const RESULT_MAX_BYTES = 256 * 1024;
export const BASH_TIMEOUT_DEFAULT_MS = 120_000;
export const BASH_TIMEOUT_MAX_MS = 900_000;
export const CORE_CAPABILITIES = ["read", "grep", "find", "ls", "edit", "write", "bash", "task-package"];
export const PROBE_BINARIES = ["codegraph", "npx", "node", "java", "mvn", "git"];

const envNum = (v: string | undefined, dflt: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

// ---------- 能力自检 ----------
export function probeCapabilities(): string[] {
  const caps = [...CORE_CAPABILITIES];
  for (const b of PROBE_BINARIES) {
    try {
      const r = spawnSync("which", [b], { timeout: 5_000, stdio: "ignore" });
      if (r.status === 0) caps.push(b);
    } catch { /* 探测失败 = 无该能力 */ }
  }
  return caps;
}

// ---------- 输出截断（UTF-8 字节边界，不切坏多字节字符） ----------
export function truncateOutput(text: string, maxBytes: number = RESULT_MAX_BYTES): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--; // 回退到字符起点
  return { text: `${buf.subarray(0, end).toString("utf8")}\n…（截断，全文 ${buf.length} 字节）`, truncated: true };
}

// ---------- 确认卡 hook（桌面原生弹窗注入；未注入 = 只读工具照跑、写类拒绝——安全默认） ----------
export type ConfirmFn = (tool: string, args: Record<string, unknown>, summary: string) => Promise<boolean>;
let confirmHook: ConfirmFn | null = null;
let confirmChain: Promise<unknown> = Promise.resolve();

export function setConfirmHook(fn: ConfirmFn | null): void { confirmHook = fn; }

const autoApproveFrom = (env: AgentEnv) =>
  ["1", "true", "on", "yes"].includes(String(env.AGENT_RUNNER_AUTO_APPROVE ?? "").trim().toLowerCase());

function describeCall(tool: string, args: Record<string, unknown>): string {
  const brief = (s: string) => (s.length > 160 ? `${s.slice(0, 160)}…` : s);
  switch (tool) {
    case "bash": return brief(String(args.command ?? ""));
    case "write": return `${args.path}（${Buffer.byteLength(String(args.content ?? ""), "utf8")} 字节）`;
    case "edit": return `${args.path}：${brief(String(args.oldText ?? ""))}`;
    default: return brief(JSON.stringify(args));
  }
}

export async function confirmExecution(tool: string, args: Record<string, unknown>, env: AgentEnv): Promise<boolean> {
  if (autoApproveFrom(env)) return true;
  const summary = describeCall(tool, args);
  if (confirmHook) {
    const run = confirmChain.then(() => confirmHook!(tool, args, summary));
    confirmChain = run.catch(() => undefined);
    return run;
  }
  return false; // 桌面版必须有 hook（原生弹窗）；无 hook = 拒绝写操作（安全默认）
}

// ---------- ~ 展开 ----------
export function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

// ---------- 7 工具执行体 ----------
function toolRead(args: Record<string, unknown>): ExecOutcome {
  const path = str(args.path);
  if (!path) return { ok: false, error: "read 需要参数 path" };
  const abs = resolvePath(expandTilde(path));
  let st;
  try { st = statSync(abs); } catch { return { ok: false, error: `文件不存在或不可访问：${abs}` }; }
  if (st.isDirectory()) return { ok: false, error: `${abs} 是目录，请用 ls` };
  try {
    const text = readFileSync(abs, "utf8");
    const { text: out, truncated } = truncateOutput(text);
    return { ok: true, result: out, truncated };
  } catch (e) { return { ok: false, error: `读取失败：${(e as Error).message}` }; }
}

function toolLs(args: Record<string, unknown>): ExecOutcome {
  const dir = resolvePath(expandTilde(str(args.path) ?? "."));
  try {
    const dirents = readdirSync(dir, { withFileTypes: true });
    const lines = dirents.map((d) => `${d.isDirectory() ? "d" : d.isSymbolicLink() ? "l" : "-"} ${d.name}`);
    const { text, truncated } = truncateOutput(lines.join("\n"));
    return { ok: true, result: text || "（空目录）", truncated };
  } catch (e) { return { ok: false, error: `ls 失败：${(e as Error).message}` }; }
}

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
  const { text, truncated } = truncateOutput(`${r.stdout ?? ""}${r.stderr ? `\n${r.stderr}` : ""}`);
  return { ok: true, result: text, truncated };
}

function toolFind(args: Record<string, unknown>): ExecOutcome {
  const glob = str(args.glob);
  if (!glob) return { ok: false, error: "find 需要参数 glob（如 *.ts）" };
  const path = resolvePath(expandTilde(str(args.path) ?? "."));
  const r = spawnSync("find", [path, "-name", glob], { timeout: 30_000, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, killSignal: "SIGTERM" });
  if (r.status !== 0 && r.status !== null) return { ok: false, error: `find 失败（exit ${r.status}）：${(r.stderr ?? "").slice(0, 500)}` };
  const { text, truncated } = truncateOutput(r.stdout ?? "");
  return { ok: true, result: text || "（无匹配）", truncated };
}

const bashTimeoutMs = (args: Record<string, unknown>) => {
  const n = Number(args.timeoutMs);
  return Math.min(Math.max(Math.round(Number.isFinite(n) && n > 0 ? n : BASH_TIMEOUT_DEFAULT_MS), 1_000), BASH_TIMEOUT_MAX_MS);
};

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
  return { ok: true, result: text, truncated };
}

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
  } catch (e) { return { ok: false, error: `write 失败：${(e as Error).message}` }; }
}

async function toolEdit(args: Record<string, unknown>, env: AgentEnv): Promise<ExecOutcome> {
  const path = str(args.path);
  const oldText = str(args.oldText);
  const newText = str(args.newText);
  if (!path || oldText === undefined || newText === undefined) return { ok: false, error: "edit 需要参数 path/oldText/newText" };
  const abs = resolvePath(expandTilde(path));
  let content: string;
  try { content = readFileSync(abs, "utf8"); } catch { return { ok: false, error: `文件不存在或不可读：${abs}` }; }
  const occurrences = content.split(oldText).length - 1;
  if (occurrences === 0) return { ok: false, error: `oldText 在 ${path} 中未出现（0 次）——检查文本` };
  if (occurrences > 1) return { ok: false, error: `oldText 在 ${path} 中出现 ${occurrences} 次（非唯一）——提供更长上下文` };
  if (!(await confirmExecution("edit", args, env))) return { ok: false, error: "用户拒绝执行" };
  try {
    writeFileSync(abs, content.replace(oldText, newText));
    return { ok: true, result: `已替换 ${path}（1 处）` };
  } catch (e) { return { ok: false, error: `edit 失败：${(e as Error).message}` }; }
}

export async function executeTool(tool: string, args: Record<string, unknown>, env: AgentEnv): Promise<ExecOutcome> {
  switch (tool) {
    case "read": return toolRead(args);
    case "ls": return toolLs(args);
    case "grep": return toolGrep(args);
    case "find": return toolFind(args);
    case "bash": return toolBash(args, env);
    case "write": return toolWrite(args, env);
    case "edit": return toolEdit(args, env);
    default: return { ok: false, error: `未知工具：${tool}` };
  }
}
