// memory-gc.ts — 记忆生命周期 GC + 去重纯函数（PLAN-MEMORY-LIFECYCLE 一期 A/B/D 共用真相源）
//
// 分层约定：
//   * 纯函数（指纹/相似度/合并计划/三分类判定）无 IO，供 scripts/memory-merge.ts（存量合并）、
//     scripts/north-star.ts（记忆健康指标）与本文件 GC 编排复用——指纹分组只有这一份实现；
//   * IO 层（scope 枚举/mem0 拉取/jsonl 备份/删除/报告）单 scope 失败不拖垮整轮（对齐 agents-backup 容错）；
//   * 干跑原则：runMemoryGcOnce 默认只写报告不删；TEAM_PI_MEMORY_GC_APPLY=1（或 opts.apply 供测试）才真删，
//     且删前先落 jsonl 备份（id/memory/metadata 全量字段，可 POST /memory/add 重灌）。
//   * 定时挂载复刻 agents-backup 的 startAgentsBackupWatch 模式：unref、stop 连首检定时器一并清。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ARTIFACT_DIR, WF_ROOT, workspaceConfigFile } from "./paths";
import { listWorkspaces } from "./workspace";
import { memDelete, memScope, readMemoryGlobal, type MemCfg } from "../memory";
import { readAllMemoryHits, type MemHitCount } from "./memory-hits";
import { loadState } from "./tickets";

// ---------- 判定参数（计划 §4：常量实现，后续可提规范包） ----------
export const EPISODIC_TTL_DAYS = 30;       // episodic：工单完结（deployed/archived）后 30 天
export const CORRECTION_IDLE_DAYS = 180;   // correction：180 天零召回
export const CONVENTION_IDLE_DAYS = 365;   // convention：365 天零召回
export const FINGERPRINT_CHARS = 30;       // 前缀指纹长度（字符）
export const MERGE_SIMILAR_MIN = 0.75;     // 组内相似度确认阈值（越高越保守=删得越少）
export const GC_FETCH_LIMIT = 2000;        // 全量拉取上限（对齐 memList 的 2000：超过说明该清理而不是继续拉）
export const GC_APPLY_ENV = "TEAM_PI_MEMORY_GC_APPLY";
export const MEMORY_CLEANUP_DIR = join(ARTIFACT_DIR, "memory-cleanup"); // 报告与备份落点（WF_ROOT 隔离，测试不碰生产）

const DAY_MS = 86_400_000;

// ---------- 原始条目与 metadata 容错（计划 §1A：metadata 可能为 None） ----------
export interface RawMemory {
  id: string;
  memory: string;
  metadata?: { ticket?: string; at?: string; kind?: string } | null;
  created_at?: string;
}

/** metadata 安全收敛：None/null/数组/被序列化成字符串的脏形态 → {ticket,at,kind} 三字段空安全对象 */
export function metaOf(m: RawMemory): { ticket: string; at: string; kind: string } {
  let meta: unknown = m?.metadata;
  if (typeof meta === "string") { try { meta = JSON.parse(meta); } catch { meta = null; } }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return { ticket: "", at: "", kind: "" };
  const o = meta as Record<string, unknown>;
  return { ticket: String(o.ticket ?? ""), at: String(o.at ?? ""), kind: String(o.kind ?? "") };
}

/** 条目时间锚：metadata.at 优先（memAdd 写入），created_at 兜底（mem0 服务端字段）；两者皆无 → 空串 */
export const itemAtOf = (m: RawMemory): string => metaOf(m).at || String(m?.created_at ?? "") || "";

// ---------- 纯函数：去重指纹 + 相似度 + 合并计划 ----------
const FP_STRIP_RE = /[\s【】|，。：]/g; // 计划 §1A：去空白/【】|，。：（只影响归一，不改原文）

/** 全文归一（不截断）：相似度确认用——截断版会让「同前缀 30 字、后缀完全不同」的两条 dice≈1 而被误删 */
export const normalizeText = (text: string): string => String(text ?? "").replace(FP_STRIP_RE, "");

/** 前 30 字符归一化指纹：措辞级微调（加粗/标点/空白）不再生成新指纹组 */
export const normalizeFingerprint = (text: string): string => normalizeText(text).slice(0, FINGERPRINT_CHARS);

const bigramCounts = (s: string): Map<string, number> => {
  const m = new Map<string, number>();
  for (let i = 0; i + 2 <= s.length; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) ?? 0) + 1); }
  return m;
};

/** 字符 bigram Dice 相似度（0..1，中文友好、零依赖、确定性）；入参做全文归一（标点不敏感），比对上限 2000 归一字符 */
export function bigramDice(a: string, b: string): number {
  const na = normalizeText(a).slice(0, 2000);
  const nb = normalizeText(b).slice(0, 2000);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const A = bigramCounts(na), B = bigramCounts(nb);
  let total = 0, inter = 0;
  for (const c of A.values()) total += c;
  for (const [g, c] of B) { total += c; inter += Math.min(c, A.get(g) ?? 0); }
  return total === 0 ? 0 : (2 * inter) / total;
}

/** 组内最优保留（计划 §1A）：有 metadata.at 且最新优先 → 内容更完整（更长） → id 字典序兜底（稳定） */
export function pickKeeper(group: RawMemory[]): RawMemory {
  return [...group].sort((a, b) => {
    const aa = metaOf(a).at, ab = metaOf(b).at;
    const hasA = aa ? 1 : 0, hasB = ab ? 1 : 0;
    if (hasA !== hasB) return hasB - hasA;
    if (hasA && aa !== ab) return aa < ab ? 1 : -1;
    if (a.memory.length !== b.memory.length) return b.memory.length - a.memory.length;
    return a.id < b.id ? -1 : 1;
  })[0];
}

export interface MergeGroup { fingerprint: string; keep: RawMemory; deletes: RawMemory[] }

/** 合并计划（保守两层，纯函数）：①前 30 字符归一化指纹分组（归一后不足 30 字的短键并入以其为前缀的长键——
 *  「短条目 + 加长版」才算同组，这正是计划的「前缀指纹」语义）②组内与 keeper 的 Dice ≥ MERGE_SIMILAR_MIN 才删。
 *  指纹同组但语义不同（相似度不足）的条目保留——误合并的代价高于漏合并（计划风险表 #2）。 */
export function planMerge(items: RawMemory[]): MergeGroup[] {
  const buckets = new Map<string, RawMemory[]>();
  for (const raw of items) {
    const memory = String(raw?.memory ?? "");
    if (!memory.trim()) continue; // 空文本无从比对：绝不进删除计划
    const fp = normalizeFingerprint(memory);
    if (!fp) continue; // 全是标点/空白 → 无指纹，跳过
    (buckets.get(fp) ?? buckets.set(fp, []).get(fp)!).push({ ...raw, id: String(raw.id), memory });
  }
  // 前缀归并：短键（归一后 <30 字）若存在以它为前缀的更长键 → 链式并入（keys 已排序，find 结果确定性）
  const keys = [...buckets.keys()].sort();
  const folded = new Map<string, string>();
  for (const k of keys) {
    if (k.length >= FINGERPRINT_CHARS) continue;
    const target = keys.find((l) => l !== k && l.startsWith(k));
    if (target) folded.set(k, target);
  }
  const resolveKey = (k: string): string => {
    let cur = k;
    for (let guard = 0; guard < 8 && folded.has(cur); guard++) cur = folded.get(cur)!; // 链式归并（防环：guard 兑底）
    return cur;
  };
  const groups = new Map<string, RawMemory[]>();
  for (const [key, bucket] of buckets) {
    const rk = resolveKey(key);
    (groups.get(rk) ?? groups.set(rk, []).get(rk)!).push(...bucket);
  }
  const out: MergeGroup[] = [];
  for (const [fp, group] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (group.length < 2) continue;
    const keep = pickKeeper(group);
    const keepNorm = normalizeText(keep.memory);
    const deletes = group.filter((m) => m.id !== keep.id && bigramDice(normalizeText(m.memory), keepNorm) >= MERGE_SIMILAR_MIN);
    if (deletes.length) out.push({ fingerprint: fp, keep, deletes });
  }
  return out;
}

// ---------- 纯函数：三分类生命周期判定（计划 §1B 矩阵） ----------
export type GcKind = "episodic" | "correction" | "convention" | "legacy";

export interface GcTicketView { stage?: string; archived?: boolean; updatedAt?: string; events?: { type: string; at: string; detail: string }[] }
export interface GcCtx {
  sidecar: Record<string, MemHitCount>;              // 召回计数（memory-hits.json 同构）；无记录/0 = 零召回
  ticketsById: Record<string, GcTicketView>;          // state.json 工单视图（测试可注入）
  now: number;                                        // 判定时钟（测试可注入）
}
export interface GcEntry { id: string; kind: GcKind; action: "delete" | "keep"; reason: string }

const DEPLOYED_EVENT_RE = /\u2192\s*deployed$/; // 与 north-star 同口径：stage 事件 detail 以「→ deployed」结尾

/** 工单完结时间锚：完结（stage=deployed 或 archived=true）才有；最近一次「→ deployed」事件优先，updatedAt 兜底 */
export function completedAtOf(t: GcTicketView | undefined): string | null {
  if (!t) return null;
  if (t.stage !== "deployed" && t.archived !== true) return null;
  const evAt = (t.events ?? [])
    .filter((e) => e.type === "stage" && DEPLOYED_EVENT_RE.test(String(e.detail ?? "")))
    .map((e) => String(e.at ?? ""))
    .sort()
    .at(-1);
  return evAt || String(t.updatedAt ?? "") || null;
}

/** 账龄（天，向下取整）；时间串缺失/不可解析 → null（调用方一律保守保留） */
export const ageDays = (at: string, now: number): number | null => {
  const t = Date.parse(at);
  return Number.isFinite(t) ? Math.floor((now - t) / DAY_MS) : null;
};

/** 三分类判定矩阵（纯函数）：
 *  episodic  = 工单完结（deployed/archived）满 30 天 → 清；无工单号/工单解析不到/未完结/时间不可判 → 保守保留
 *  correction = 180 天零召回 → 清；有召回或账龄不足或无时间 → 保留
 *  convention = 365 天零召回 → 清；同上保留
 *  legacy（旧数据无 kind）= 按 convention 最长保守档口径判定，reason 注明（一期只干跑，先看报告质量） */
export function classifyMemoryGc(item: { id: string; kind?: string; ticket?: string; at?: string }, ctx: GcCtx): GcEntry {
  const kind: GcKind = item.kind === "episodic" || item.kind === "correction" || item.kind === "convention" ? item.kind : "legacy";
  const hits = Number(ctx.sidecar[item.id]?.hits) || 0;
  if (kind === "episodic") {
    if (!item.ticket) return { id: item.id, kind, action: "keep", reason: "episodic：无工单号（保守保留）" };
    const t = ctx.ticketsById[item.ticket];
    if (!t) return { id: item.id, kind, action: "keep", reason: `episodic：工单 ${item.ticket} 在 state.json 解析不到（保守保留）` };
    const doneAt = completedAtOf(t);
    if (!doneAt) return { id: item.id, kind, action: "keep", reason: `episodic：工单未完结（stage=${t.stage ?? "?"}）` };
    const days = ageDays(doneAt, ctx.now);
    if (days === null) return { id: item.id, kind, action: "keep", reason: "episodic：完结时间不可解析（保守保留）" };
    return days >= EPISODIC_TTL_DAYS
      ? { id: item.id, kind, action: "delete", reason: `episodic：工单完结 ${days} 天（≥${EPISODIC_TTL_DAYS}）` }
      : { id: item.id, kind, action: "keep", reason: `episodic：工单完结仅 ${days} 天（<${EPISODIC_TTL_DAYS}）` };
  }
  const ttl = kind === "correction" ? CORRECTION_IDLE_DAYS : CONVENTION_IDLE_DAYS;
  const label = kind === "legacy" ? `未分类（按 convention ${CONVENTION_IDLE_DAYS} 天保守口径）` : kind;
  if (hits > 0) return { id: item.id, kind, action: "keep", reason: `${label}：有召回 ${hits} 次，不清` };
  const days = ageDays(item.at ?? "", ctx.now);
  if (days === null) return { id: item.id, kind, action: "keep", reason: `${label}：无写入时间，账龄不可判（保守保留）` };
  return days >= ttl
    ? { id: item.id, kind, action: "delete", reason: `${label}：零召回且账龄 ${days} 天（≥${ttl}）` }
    : { id: item.id, kind, action: "keep", reason: `${label}：零召回但账龄仅 ${days} 天（<${ttl}）` };
}

export interface GcCandidate extends RawMemory { scope: string }

/** 逐条判定（保留 full 计划——dry-run 报告要看全部 keep/delete 理由，跑一周看质量再开真删） */
export function planMemoryGc(items: GcCandidate[], ctx: GcCtx): Array<GcEntry & { scope: string; memory: string }> {
  return items.map((it) => {
    const meta = metaOf(it);
    const entry = classifyMemoryGc({ id: it.id, kind: meta.kind || undefined, ticket: meta.ticket || undefined, at: itemAtOf(it) }, ctx);
    return { ...entry, scope: it.scope, memory: it.memory };
  });
}

// ---------- IO：scope 枚举 / mem0 拉取 / 备份 / 删除 / 报告 ----------
/** scope 遍历源（计划风险表 #3）：listWorkspaces() 全量 + 各自 workspace.json 的 memory.scope（留空=项目名） */
export function knownMemoryScopes(root: string = WF_ROOT): string[] {
  const out = new Set<string>();
  for (const ws of listWorkspaces(root)) {
    let cfg: unknown;
    try { cfg = JSON.parse(readFileSync(workspaceConfigFile(ws.name), "utf8")); } catch { cfg = {}; }
    const o = (cfg && typeof cfg === "object" && !Array.isArray(cfg) ? cfg : {}) as Record<string, unknown>;
    const scope = memScope({ ...o, name: (typeof o.name === "string" && o.name) || ws.name });
    if (scope) out.add(scope);
  }
  return [...out].sort();
}

/** mem0 全局 url（WF_ROOT/memory.json，与 memCfgOf 同一真相源） */
export const memoryGlobalUrl = (root: string = WF_ROOT): string => readMemoryGlobal(join(root, "memory.json")).url;

/** 全量拉取一个 scope：GET /memories?user_id=&limit=2000（REST 契约与 memory.ts memList 同源，metaOf 容错 None） */
export async function gcFetchScopeMemories(url: string, scope: string, timeoutMs = 15_000): Promise<RawMemory[]> {
  const base = url.replace(/\/+$/, "");
  const r = await fetch(`${base}/memories?user_id=${encodeURIComponent(scope)}&limit=${GC_FETCH_LIMIT}`, {
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`mem0 ${r.status}`);
  const j = await r.json().catch(() => ({}));
  const arr = Array.isArray(j) ? j : j?.results ?? [];
  return arr
    .map((x: any) => ({
      id: String(x?.id ?? ""),
      memory: String(x?.memory ?? x?.data ?? ""),
      metadata: x?.metadata ?? null,
      created_at: x?.created_at ? String(x.created_at) : undefined,
    }))
    .filter((x: RawMemory) => x.id);
}

/** 文件名安全段：scope 可能含 / : org 等字符 */
export const safeTag = (s: string): string => s.replace(/[^\w.-]+/g, "_").slice(0, 80) || "scope";

export const stampNow = (d: Date = new Date()): string => {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

/** jsonl 备份（一行一条全量字段：id/memory/metadata/created_at/user_id——可 POST /memory/add 重灌文本） */
export function backupMemoriesJsonl(items: Array<RawMemory & { scope?: string }>, file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    items.map((it) => JSON.stringify({ id: it.id, memory: it.memory, metadata: it.metadata ?? null, created_at: it.created_at ?? null, user_id: it.scope ?? "" })).join("\n") + (items.length ? "\n" : ""),
  );
}

/** 报告卫生：只裁 -gc-report.json（保留 keep 份，文件名 stamp 前缀字典序=时间序）；*.jsonl 备份永不清 */
export function pruneGcReports(keep = 30, dir: string = MEMORY_CLEANUP_DIR): string[] {
  let names: string[] = [];
  try { names = readdirSync(dir).filter((f) => f.endsWith("-gc-report.json")).sort(); } catch { return []; }
  const doomed = names.slice(0, Math.max(0, names.length - keep));
  for (const f of doomed) { try { rmSync(join(dir, f)); } catch { /* 单份裁剪失败不影响其余 */ } }
  return doomed;
}

/** state.json 容错读取（只读视图）：损坏 → 空表 → 所有 episodic 保守保留 */
const safeTicketsById = (): Record<string, GcTicketView> => {
  try { return ((loadState() as { tickets?: Record<string, GcTicketView> })?.tickets ?? {}); } catch { return {}; }
};

export interface GcRunOpts {
  url?: string;                                   // 缺省读 WF_ROOT/memory.json
  scopes?: string[];                              // 缺省 knownMemoryScopes()
  now?: number;                                   // 判定时钟（测试注入）
  apply?: boolean;                                // 真删开关（测试注入；运行时用 TEAM_PI_MEMORY_GC_APPLY=1）
  ticketsById?: Record<string, GcTicketView>;     // 工单视图（测试注入；缺省读 state.json）
  sidecar?: Record<string, MemHitCount>;          // 召回计数（测试注入；缺省读 memory-hits.json）
  quiet?: boolean;                                // 不打 console（测试降噪）
}
export interface GcScopeReport {
  scope: string; total: number; deleteCount: number;
  entries: Array<{ id: string; kind: GcKind; action: "delete" | "keep"; reason: string }>;
  error?: string; backupFile?: string; deletedOk: string[]; deletedFail: Array<{ id: string; error: string }>;
}
export interface GcRunReport { startedAt: string; finishedAt: string; apply: boolean; reportFile?: string; skipped?: string; deleteTotal: number; scopes: GcScopeReport[] }

/** 一轮 GC：拉全量 → 三分类判定 → 报告落 artifacts/memory-cleanup/ →（仅 apply）备份先行后逐条删除。
 *  单 scope 拉取失败只记 error 不拖垮整轮；删除逐条容错（失败下轮重试）。 */
export async function runMemoryGcOnce(opts: GcRunOpts = {}): Promise<GcRunReport> {
  const startedAt = new Date().toISOString();
  const finish = (r: Omit<GcRunReport, "startedAt" | "finishedAt">): GcRunReport => ({ ...r, startedAt, finishedAt: new Date().toISOString() });

  const url = opts.url ?? memoryGlobalUrl();
  if (!url) return finish({ apply: false, scopes: [], deleteTotal: 0, skipped: "memory 未配置（WF_ROOT/memory.json 无 url）" });
  const scopes = opts.scopes ?? knownMemoryScopes();
  if (!scopes.length) return finish({ apply: false, scopes: [], deleteTotal: 0, skipped: "没有已知 workspace scope" });
  const ctx: GcCtx = {
    sidecar: opts.sidecar ?? readAllMemoryHits(),
    ticketsById: opts.ticketsById ?? safeTicketsById(),
    now: opts.now ?? Date.now(),
  };
  const apply = opts.apply === true || process.env[GC_APPLY_ENV] === "1";

  const stamp = stampNow();
  const perScope: Array<{ rep: GcScopeReport; doomed: Array<GcCandidate> }> = [];
  let deleteTotal = 0;
  const doomedAll: GcCandidate[] = [];

  for (const scope of scopes) {
    const rep: GcScopeReport = { scope, total: 0, deleteCount: 0, entries: [], deletedOk: [], deletedFail: [] };
    try {
      const items = (await gcFetchScopeMemories(url, scope)).map((x) => ({ ...x, scope }));
      rep.total = items.length;
      rep.entries = planMemoryGc(items, ctx).map(({ id, kind, action, reason }) => ({ id, kind, action, reason }));
      const doomed = rep.entries.filter((e) => e.action === "delete").map((e) => items.find((x) => x.id === e.id)!).filter(Boolean);
      rep.deleteCount = doomed.length;
      perScope.push({ rep, doomed });
      doomedAll.push(...doomed);
      deleteTotal += doomed.length;
    } catch (e: any) { rep.error = String(e?.message ?? e); perScope.push({ rep, doomed: [] }); }
  }

  // 删除门（计划 §5 风险 #1）：干跑只报告；真删必须先备份落盘成功——没备份成功绝不动 mem0
  let backupFile: string | undefined;
  if (apply && doomedAll.length) {
    backupFile = join(MEMORY_CLEANUP_DIR, `${stamp}-gc-delete.jsonl`);
    backupMemoriesJsonl(doomedAll, backupFile);
  }
  if (apply && backupFile) {
    const cfg: MemCfg = { url, enabled: true, scope: "gc" };
    for (const { rep, doomed } of perScope) {
      for (const it of doomed) {
        try { await memDelete(cfg, it.id); rep.deletedOk.push(it.id); }
        catch (e: any) { rep.deletedFail.push({ id: it.id, error: String(e?.message ?? e) }); }
      }
    }
  }
  for (const { rep } of perScope) rep.backupFile = backupFile;

  mkdirSync(MEMORY_CLEANUP_DIR, { recursive: true });
  const reportFile = join(MEMORY_CLEANUP_DIR, `${stamp}-gc-report.json`);
  const report = finish({ apply, scopes: perScope.map(({ rep }) => rep), deleteTotal, reportFile });
  writeFileSync(reportFile, JSON.stringify(report, null, 2) + "\n");
  pruneGcReports();

  if (!opts.quiet) {
    const total = report.scopes.reduce((n, s) => n + s.total, 0);
    const errs = report.scopes.filter((s) => s.error).length;
    console.log(`[memory-gc] ${apply ? "APPLY（真删）" : "dry-run（只报告）"}：扫描 ${report.scopes.length} 个 scope / ${total} 条记忆，命中清理 ${report.deleteTotal} 条${apply && backupFile ? `（备份 ${backupFile}）` : ""}${errs ? `，${errs} 个 scope 拉取失败已跳过` : ""} → ${reportFile}`);
  }
  return report;
}

// ---------- 每日定时（复刻 startAgentsBackupWatch：重复 start 幂等 / unref 不阻塞退出 / stop 连首检一并清） ----------
let gcTimer: ReturnType<typeof setInterval> | null = null;
let gcBoot: ReturnType<typeof setTimeout> | null = null;

export function startMemoryGcWatch(intervalMs = 24 * 3600_000, initialDelayMs = 30_000): void {
  if (gcTimer || gcBoot) return; // 重复 start 幂等（单例定时器）
  gcBoot = setTimeout(() => {
    gcBoot = null;
    runMemoryGcOnce().catch((e) => console.warn(`[memory-gc] 首轮失败（下轮重试）:`, (e as Error).message));
  }, initialDelayMs);
  gcBoot.unref?.(); // 启动后 30s 首轮（不阻塞启动/退出）
  gcTimer = setInterval(() => {
    runMemoryGcOnce().catch((e) => console.warn(`[memory-gc] 定时轮失败（下轮重试）:`, (e as Error).message));
  }, intervalMs);
}

export function stopMemoryGcWatchForTest(): void {
  if (gcTimer) { clearInterval(gcTimer); gcTimer = null; }
  if (gcBoot) { clearTimeout(gcBoot); gcBoot = null; } // 首检一并清：stop 后不得再开火
}
