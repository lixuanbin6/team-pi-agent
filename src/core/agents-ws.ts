// agents-ws.ts — agent 工作区产品化（纯逻辑层，PLAN-AGENTS-WS 阶段 1）
// 数据面：agents/<ws>/{workspace.json, scripts/, prompts/, skills/}——目录即工作区，workspace.json 存在即合法（对齐 core/workspace 语义）。
// 分工：本文件不持有路由与内核状态；HTTP 编排（校验顺序/错误码/审计）在 routes/agents-ws.ts。
import { readFileSync, readdirSync, existsSync, statSync, mkdirSync, cpSync, openSync, readSync, closeSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import { WF_ROOT } from "./paths";

// ---------- 路径 ----------
export const agentWsRoot = (name: string) => join(WF_ROOT, "agents", name);
export const agentWsExists = (name: string) => existsSync(agentWsRoot(name));

// 回收站根：DELETE 一律移入此处而非硬删（沿用 skillsTrashRoot 模式）。
// 惰性读 env（PI_AGENTS_TRASH_DIR）：测试在模块加载后设值也能生效，回收断言全部落在临时目录。
export function agentTrashRoot(): string {
  return process.env.PI_AGENTS_TRASH_DIR ?? join(homedir(), ".pi", "trash", "agents");
}

// 快照备份根：删除等不可逆动作前强制快照（PLAN §4，阶段 3 backup 路由复用同一函数）。
// 同上惰性读 env（PI_AGENTS_BACKUP_DIR）——风险表 #6「trash/backup root 惰性 env 覆盖」，测试不写穿生产。
export function agentsBackupRoot(): string {
  return process.env.PI_AGENTS_BACKUP_DIR ?? join(homedir(), ".pi", "backups", "agents");
}

// <yyyyMMdd-HHmmss>-<stem> 命名 + 重名自动加序号（不覆盖既有条目，对齐 DELETE /skills 的回收命名）
export function nextStampedDir(root: string, stem: string): string {
  mkdirSync(root, { recursive: true });
  const t = new Date(); const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}`;
  const base = join(root, `${stamp}-${stem}`);
  let dest = base;
  for (let i = 2; existsSync(dest); i++) dest = `${base}-${i}`;
  return dest;
}

// ---------- 概览（GET /agents/workspaces 的 list 项） ----------
export interface AgentWsOverview {
  name: string;
  hasConfig: boolean; // workspace.json 存在即配置齐全；手工 mkdir 的裸目录自标 false（listWorkspaces 对 agents 无条件收录，列表 API 需自标）
  description?: string;
  mcpCount: number;
  skillsCount: number; // skills/ 只数含 SKILL.md 的子目录（对齐 loadSkillsList 扫描语义）
  scriptsCount: number;
  promptsCount: number;
  totalBytes: number; // 递归字节和；符号链接不跟随（_shared 团队技能本体不重复计入）
  mtime: string; // 目录 ISO 时间
}

const countEntries = (dir: string, skillMode = false): number => {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  let n = 0;
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    if (skillMode) { if (e.isDirectory() && existsSync(join(dir, e.name, "SKILL.md"))) n++; }
    else n++;
  }
  return n;
};

// 递归统计（. 开头跳过；symlink 跳过；坏条目按 0；深度限 8 防异常嵌套）。
// maxMtimeMs：内容指纹用（阶段 3 自动快照跳过依据）——同字节数的内容改写 mtime 必变，指纹才不会漏检。
export const walkStats = (dir: string, depth = 0): { files: number; bytes: number; maxMtimeMs: number } => {
  if (depth > 8) return { files: 0, bytes: 0, maxMtimeMs: 0 };
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return { files: 0, bytes: 0, maxMtimeMs: 0 }; }
  let files = 0, bytes = 0, maxMtimeMs = 0;
  for (const e of entries) {
    if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      const s = walkStats(p, depth + 1);
      files += s.files; bytes += s.bytes;
      if (s.maxMtimeMs > maxMtimeMs) maxMtimeMs = s.maxMtimeMs;
    } else {
      files++;
      try { const st = statSync(p); bytes += st.size; if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs; } catch {}
    }
  }
  return { files, bytes, maxMtimeMs };
};

export function overviewOf(name: string): AgentWsOverview {
  const dir = agentWsRoot(name);
  const cfgFile = join(dir, "workspace.json");
  const cfg: any = (() => { try { return JSON.parse(readFileSync(cfgFile, "utf8")); } catch { return null; } })();
  return {
    name,
    hasConfig: existsSync(cfgFile),
    ...(typeof cfg?.description === "string" && cfg.description ? { description: cfg.description } : {}),
    mcpCount: Array.isArray(cfg?.mcp) ? cfg.mcp.length : 0,
    skillsCount: countEntries(join(dir, "skills"), true),
    scriptsCount: countEntries(join(dir, "scripts")),
    promptsCount: countEntries(join(dir, "prompts")),
    totalBytes: walkStats(dir).bytes,
    mtime: new Date(statSync(dir).mtimeMs).toISOString(),
  };
}

// agents/ 根下全部工作区（. 开头隐藏条目不是工作区，对齐 listWorkspaces 的点跳过；无 agents/ 根返回空）
export function listAgentWorkspaces(): AgentWsOverview[] {
  const root = join(WF_ROOT, "agents");
  if (!existsSync(root)) return [];
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => overviewOf(e.name));
}

// ---------- 文本文件判定（文件管理域） ----------
export const TEXT_EXTS = [".md", ".txt", ".json", ".yaml", ".yml", ".sh", ".ts", ".js", ".py", ".toml"];

// 名按扩展白名单；head（前 8KB 字节，可选）含 NUL 即二进制（文本文件不会合法出现 NUL）
export function isTextFile(name: string, head?: Uint8Array): boolean {
  const lower = name.toLowerCase();
  if (!TEXT_EXTS.some((ext) => lower.endsWith(ext))) return false;
  if (head) for (let i = 0; i < head.length; i++) if (head[i] === 0) return false;
  return true;
}

export const READ_LIMIT = 256 * 1024; // 读超限：截断返回 + truncated:true（不报错，编辑器仍能打开头部）
export const WRITE_LIMIT = 512 * 1024; // 写超限：整单拒绝（防单请求把巨型内容写进工作区）

// 只读前 limit 字节：stat 先查大小，超限文件不整读进内存（风险表 #7）
export function readFileHead(file: string, limit = READ_LIMIT): Buffer {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(Math.min(limit, Math.max(1, statSync(file).size)));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n);
  } finally { closeSync(fd); }
}

// 前 8KB 含 NUL 即判二进制（读路径拒读依据）
export const headHasNul = (buf: Uint8Array): boolean => {
  const end = Math.min(buf.length, 8192);
  for (let i = 0; i < end; i++) if (buf[i] === 0) return true;
  return false;
};

// ---------- 快照（删除等不可逆动作的前置守卫；阶段 3 backup/restore 路由复用同一函数） ----------
// 目录级拷贝到 dest（缺省 <backupRoot>/<stamp>-<name>，重名加序号）。排除 .DS_Store 与 *.log：
// 运行时本地产物（ticket_watch.log 等）不属于工作区配置本体，快照不收（阶段 3 测试清单的排除项先行落地）。
// 「不可跳过」：失败向上抛异常，调用方必须中止动作——不允许「先删再说」。
export function snapshotAgentWs(name: string, dest?: string): { dir: string; files: number; bytes: number } {
  const src = agentWsRoot(name);
  if (!existsSync(src)) throw new Error(`agent 工作区 ${name} 不存在，无法快照`);
  const dir = dest ?? nextStampedDir(agentsBackupRoot(), name);
  cpSync(src, dir, { recursive: true, filter: (s) => basename(s) !== ".DS_Store" && !basename(s).endsWith(".log") });
  const st = walkStats(dir);
  return { dir, files: st.files, bytes: st.bytes };
}
