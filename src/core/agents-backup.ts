// agents-backup.ts — agent 工作区独立快照备份（PLAN-AGENTS-WS §4，阶段 3）
// 方案：独立快照、不扩 sync-bootstrap——agents/ 是运行时本地产物（ticket_watch.log、.DS_Store、可执行文件），
// 进 git 仓库不合适；sync-bootstrap 守卫只对 JSON 有定义，agents/ 塞进去只能降级为无守卫逐文件 cp；
// 快照单向 append-only，结构上不可能写反（两次事故的高危形态从根上排除）。
// 与阶段 1 的关系：backupRoot/snapshotAgentWs 已在 agents-ws.ts 落地（删除前强制快照），此处单源复用，不造第二份实现。
// 本文件不持有路由与内核状态；HTTP 编排（校验顺序/错误码/审计）在 routes/agents-ws.ts。
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, cpSync } from "node:fs";
import { join, resolve as pathResolve, sep } from "node:path";
import { WF_ROOT } from "./paths";
import { agentWsRoot, agentsBackupRoot, snapshotAgentWs, walkStats } from "./agents-ws";

// 备份根：阶段 1 已定义（PI_AGENTS_BACKUP_DIR 惰性 env，缺省 ~/.pi/backups/agents）——导出别名复用同一真相源。
export const backupRoot = agentsBackupRoot;
// 快照本体（stamp 目录 + 排除 .DS_Store/*.log + files/bytes 统计）同样单源复用；createBackup 即默认目标的快照。
export { snapshotAgentWs };

// ---------- createBackup：一次手工/自动备份 = 快照到 <stamp>-<name>（重名自动加序号，不覆盖既有条目） ----------
export function createBackup(name: string): { dir: string; files: number; bytes: number } {
  return snapshotAgentWs(name); // 工作区不存在时向上抛（调用方负责 404/中止）
}

// ---------- 备份条目清单 ----------
// 条目命名 <yyyyMMdd-HHmmss>-<ws>(-<序号>)?；同秒连发靠 agents-ws.nextStampedDir 的序号保证互不覆盖。
// 排序不能按原始 basename 字典序：同秒内 `-2` 会排在 `-10` 后面——解析出 stamp+序号按数值拼排序键。
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const backupEntryRe = (name: string) => new RegExp(`^\\d{8}-\\d{6}-${escapeRe(name)}(-\\d+)?$`);

export interface BackupEntry { dir: string; ts: string; files: number; bytes: number }

// listBackups：新→旧。ts 从 stamp 反解为本地时间 ISO 形态（秒级，与命名精度一致）。
export function listBackups(name: string): BackupEntry[] {
  const root = backupRoot();
  if (!existsSync(root)) return [];
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const re = backupEntryRe(name);
  const keyed = entries
    .filter((e) => e.isDirectory() && re.test(e.name))
    .map((e) => {
      const m = /^(\d{8}-\d{6})-(.+?)(?:-(\d+))?$/.exec(e.name);
      return { name: e.name, key: `${m?.[1] ?? "0"}-${String(Number(m?.[3] ?? 1)).padStart(6, "0")}` };
    })
    .sort((a, b) => (a.key < b.key ? 1 : -1)); // 新→旧
  const out: BackupEntry[] = [];
  for (const { name: b } of keyed) {
    const dir = join(root, b);
    const st = walkStats(dir);
    const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(b);
    out.push({ dir, ts: m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}` : b, files: st.files, bytes: st.bytes });
  }
  return out;
}

// pruneBackups：保留策略每工作区 keep=20 份，超出部分从旧到新裁掉（快照是纯增量，裁剪只是磁盘卫生）。
export function pruneBackups(name: string, keep = 20): string[] {
  const doomed = listBackups(name).slice(keep); // listBackups 已按新→旧排序，slice(keep) 即最旧的
  const removed: string[] = [];
  for (const d of doomed) {
    try { rmSync(d.dir, { recursive: true, force: true }); removed.push(d.dir); }
    catch { /* 单份裁剪失败不影响其余（下轮再试） */ }
  }
  return removed;
}

// ---------- restore ----------
// 越界防护（风险表 #3「恢复方向」）：条目接受 basename 或绝对路径，但 realpath 必须落在 backupRoot 内——
// 词法前缀 + realpath 双防线，语义同 routes/meta 的 safeInsideBase（core 层不反向依赖 routes，就地同款实现）。
export function resolveBackupEntry(entry: string): string | null {
  if (typeof entry !== "string" || !entry || entry.startsWith(".")) return null;
  const base = pathResolve(backupRoot());
  const full = pathResolve(base, entry);
  if (full !== base && !full.startsWith(base + sep)) return null;
  try {
    const realBase = realpathSync(base);
    const real = realpathSync(full);
    if (real !== realBase && !real.startsWith(realBase + sep)) return null;
    return real;
  } catch { return full; } // 目标不存在时 realpath ENOENT——不可能有 symlink 组件，词法结果交上层 existsSync 判 404
}

// restoreBackup：覆盖前【强制】对运行时现状做 preRestore 快照，无 force 旁路（计划 §2/§7 风险表 #3）。
// 顺序：preRestore 快照 → rm 运行时目录 → 整目录拷回；快照失败向上抛，调用方必须中止——不允许「没保住旧状态就覆盖」。
// preRestore 快照同样是 append-only 条目（<stamp>-<name>），自然进入该工作区的保留策略。
export function restoreBackup(name: string, backup: string): { preRestoreSnapshot: string; files: number } {
  const dir = resolveBackupEntry(backup);
  if (!dir || !existsSync(dir)) throw new Error(`备份 ${backup} 不存在`);
  const pre = snapshotAgentWs(name); // 工作区不存在在这里抛（路由层提前 404，此处双保险）
  const wsDir = agentWsRoot(name);
  rmSync(wsDir, { recursive: true, force: true });
  mkdirSync(wsDir, { recursive: true });
  cpSync(dir, wsDir, { recursive: true }); // 快照里本就不含 .DS_Store/*.log，拷回即忠实还原
  return { preRestoreSnapshot: pre.dir, files: walkStats(wsDir).files };
}

// ---------- 每日定时自动快照（复刻 kernel startPluginUpdateWatch 模式：指纹未变跳过） ----------
const listWsNames = (): string[] => {
  const root = join(WF_ROOT, "agents");
  if (!existsSync(root)) return [];
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name);
  } catch { return []; }
};

// 指纹按工作区粒度：[files, bytes, maxMtimeMs]——maxMtimeMs 保证「同字节数的内容改写」也会翻牌；
// 繁忙工作区有变化不会拖着安静工作区陪跑拷贝。
const wsFingerprint = (n: string): string => {
  const s = walkStats(agentWsRoot(n));
  return JSON.stringify([s.files, s.bytes, s.maxMtimeMs]);
};

let lastFingerprints: Record<string, string> = {};

// 单轮自动快照（导出供测试/定时器共用）：指纹与上一轮相同的工作区 → 跳过拷贝（但保留策略照常兑现，
// 手工造出的超储份也会被裁回 20）；有变化 → 快照 + 20 份裁剪，返回新建快照目录。
// 单工作区失败不拖垮整轮（下轮重试，对齐 plugin watch 容错）。
export function autoBackupOnce(): string[] {
  const made: string[] = [];
  const seen: Record<string, string> = {};
  for (const n of listWsNames()) {
    const fp = wsFingerprint(n);
    seen[n] = fp;
    if (lastFingerprints[n] === fp) { try { pruneBackups(n); } catch {} continue; } // 指纹未变跳过拷贝，仅兑现裁剪
    try {
      const b = createBackup(n);
      pruneBackups(n);
      made.push(b.dir);
    } catch (e) { console.warn(`[agents-backup] ${n} 自动快照失败（下轮重试）:`, (e as Error).message); }
  }
  lastFingerprints = seen;
  return made;
}

let backupTimer: ReturnType<typeof setInterval> | null = null;
let backupBoot: ReturnType<typeof setTimeout> | null = null;

// start/stop 导出供 kernel 装配（对齐 startPluginUpdateWatch：启动流程同步调用；首轮延迟不阻塞启动）。
export function startAgentsBackupWatch(intervalMs = 24 * 3600_000, initialDelayMs = 30_000): void {
  if (backupTimer || backupBoot) return; // 重复 start 幂等（单例定时器）
  backupBoot = setTimeout(() => { backupBoot = null; autoBackupOnce(); }, initialDelayMs);
  backupBoot.unref?.(); // 启动后 30s 首轮（不阻塞启动/退出）
  backupTimer = setInterval(() => { autoBackupOnce(); }, intervalMs);
}
export function stopAgentsBackupWatchForTest(): void {
  if (backupTimer) { clearInterval(backupTimer); backupTimer = null; }
  if (backupBoot) { clearTimeout(backupBoot); backupBoot = null; } // 首检一并清：stop 后不得再开火
}
export function resetAgentsBackupStateForTest(): void { lastFingerprints = {}; }
