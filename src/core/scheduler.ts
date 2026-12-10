// scheduler.ts — 定时任务（收编 launchd ticket_watch；单阶段工作流 + cron 触发）
// cron 解析用极简 5 字段匹配（分 时 日 月 周），足够 */30 与每日场景；不引库
import { readFileSync, writeFileSync, existsSync, renameSync, appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT, SCHED_FILE, SCHED_HIST_FILE } from "./paths";
import { getCurrentWorkspace } from "./workspace";

export interface SchedTask { name: string; cron: string; role: string; prompt: string; enabled: boolean;
  /** 一次性任务：忽略 cron，下一次巡检即执行，跑完自动 enabled=false。用于「某事件发生后尽快跑一次」的场景（如迭代复盘）。 */
  once?: boolean; title?: string; assignee?: string; planStart?: string; planEnd?: string; status?: string; lastRun?: { at: string; reply: string; ok: boolean }; history?: { at: string; ok: boolean; reply: string; catchUp?: boolean }[] }
export const loadSched = (): Record<string, SchedTask> =>
  existsSync(SCHED_FILE) ? JSON.parse(readFileSync(SCHED_FILE, "utf8")) : {};

/** POST /schedule 的 patch 字段集：前端编辑表单/行内编辑提交的已知字段（服务端字段不在其中） */
export interface SchedPatch { name: string; cron: string; role: string; prompt: string; enabled?: boolean;
  once?: boolean; title?: string; assignee?: string; planStart?: string; planEnd?: string; status?: string }

/**
 * POST /schedule 合并保存：prev 字段全量铺底，再覆盖本次提交的字段（mergeSchedPatch）。
 * 背景（本函数立项原因）：旧实现按固定清单整包重建任务对象、只回填 lastRun——
 * once 与 history 被静默抹掉：once 一次性任务被行内编辑（改负责人/日期/状态）后变常驻任务，
 * history 失败台账清零（F2-1「失败可见」随之失明）。修复规则：
 * - prev 的全部字段先铺底（once/history/lastRun 及未来新增字段不丢）；
 * - 已知字段覆盖为提交值（表单/行内编辑总是带全已知字段，缺席即清空，语义不变）；
 * - once 显式采信布尔值（false=可清），缺省沿用 prev（旧前端不带 once 时不再误清）；
 * - history/lastRun 是服务端写字段，永不采信请求体，只回填 prev。
 */
export function mergeSchedPatch(prev: SchedTask | undefined, p: SchedPatch): SchedTask {
  return {
    ...(prev ?? {}),
    name: p.name, cron: p.cron, role: p.role, prompt: p.prompt, enabled: p.enabled ?? true,
    title: p.title?.trim() || undefined, assignee: p.assignee?.trim() || undefined,
    planStart: p.planStart || undefined, planEnd: p.planEnd || undefined, status: p.status || undefined,
    once: typeof p.once === "boolean" ? p.once : prev?.once,
    history: prev?.history, lastRun: prev?.lastRun,
  };
}

// F1-1：临时文件 + rename 原子写（对齐 conv-store/saveState 模式）——写中途 kill 不留半截文件，
// 半截 JSON 会让 loadSched 在定时器回调里抛错（tick 已加防崩，但源头不产坏文件才是根治）。
export const saveSched = (t: Record<string, SchedTask>) => { const tmp = SCHED_FILE + ".tmp"; writeFileSync(tmp, JSON.stringify(t, null, 2)); renameSync(tmp, SCHED_FILE); };

export function cronMatches(cron: string, d: Date): boolean {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return false;
  const vals = [d.getMinutes(), d.getHours(), d.getDate(), d.getMonth() + 1, d.getDay()];
  // F2-1：weekday 支持 0/7 双表示（vixie cron 语义）——值 0（周日）同时尝试 7
  return f.every((p, i) => p.split(",").some((part) => fieldHit(part, vals[i], [0, 0, 1, 1, 0][i]) || (i === 4 && vals[i] === 0 && fieldHit(part, 7, 0))));
}
// 单个原子（不含逗号）：* | */n | a | a-b | a-b/n | a/n。步进基准：*/n 从域下界起算（分/时/周从 0，日/月从 1）。
// F2-1：非数字字段/步进 0（*/0 → NaN 历史上静默永不命中）一律显式不匹配——保存侧 validateCron 会在入口拦住。
function fieldHit(part: string, v: number, domainBase: number): boolean {
  let body = part, step = 1;
  const slash = part.indexOf("/");
  if (slash >= 0) {
    body = part.slice(0, slash);
    const s = Number(part.slice(slash + 1));
    if (!Number.isInteger(s) || s < 1) return false; // */0、*/abc → 不匹配
    step = s;
  }
  const dash = body.indexOf("-");
  let lo: number, hi: number;
  if (dash >= 0) { lo = Number(body.slice(0, dash)); hi = Number(body.slice(dash + 1)); }
  else if (body === "*") { lo = domainBase; hi = Number.MAX_SAFE_INTEGER; }
  else { lo = hi = Number(body); }
  if (!Number.isInteger(lo) || !Number.isInteger(hi)) return false; // 非数字字段 → 不匹配
  if (v < lo || v > hi) return false;
  if (step === 1) return true;
  return (v - (body === "*" ? domainBase : lo)) % step === 0;
}

// F2-1：cron 深度校验（admin.ts 保存路径调用）。返回 null=合法，否则返回人话错误信息。
// 此前只验字段数，坏 cron 落盘后：*/0 产生 NaN 匹配永不触发、非数字字段静默不跑、
// 1-5 区间在旧 matcher 里永假——任务从建就死，UI 还显示 enabled 挺好。
export function validateCron(cron: string): string | null {
  const f = String(cron ?? "").trim().split(/\s+/).filter(Boolean);
  if (f.length !== 5) return "cron 需 5 字段（分 时 日 月 周）";
  const domains: [number, number, string][] = [[0, 59, "分"], [0, 23, "时"], [1, 31, "日"], [1, 12, "月"], [0, 7, "周"]];
  for (let i = 0; i < 5; i++) {
    const label = `第${i + 1}字段「${f[i]}」`;
    for (const part of f[i].split(",")) {
      let body = part;
      if (part.includes("/")) {
        const [range, step] = part.split("/");
        body = range;
        const s = Number(step);
        if (step === "" || !Number.isInteger(s) || s < 1) return `${label}步进必须为正整数（*/0 会产生 NaN 匹配，永不触发）`;
      }
      if (body === "*") continue;
      const segs = body.split("-");
      if (segs.some((s) => s === "")) return `${label}区间两侧必须都是数字`;
      if (segs.length > 2) return `${label}不是合法区间（至多一个 -）`;
      const nums = segs.map((x) => Number(x));
      if (nums.some((x) => !Number.isInteger(x))) return `${label}含非数字`;
      const [min, max, name] = domains[i];
      const [lo, hi = lo] = nums;
      if (lo < min || lo > max || hi < min || hi > max) return `${label}超出${name}范围 ${min}-${max}`;
      if (hi < lo) return `${label}区间起点大于终点`;
    }
  }
  return null;
}

/** 本轮巡检该不该跑。once 任务只看 enabled；普通任务看 cron。 */
export function isDue(t: Pick<SchedTask, "enabled" | "once" | "cron">, now: Date): boolean {
  if (!t.enabled) return false;
  if (t.once) return true;
  return cronMatches(t.cron, now);
}

// ---------- F3（任务 2.1）：nextRunAt 计算 + 错过补跑 + ExecutionRecord 落盘 ----------
// 依然只用现有 cronMatches/fieldHit/validateCron，不引库；时间一律显式传参（测试用假 now 注入）。

/** 下一次触发时间：严格晚于 after 的第一个命中分钟。非法 cron（含步进 0、越界）→ null。
 *  逐分钟扫描但按域整块跳跃（月不命中跳下月、日/周不命中跳明天、时不命中跳下整点），
 *  上限 400 天（覆盖 "0 0 1 1 *" 的年度等待），无解返回 null。 */
export function nextCronRun(cron: string, after: Date): Date | null {
  const f = String(cron ?? "").trim().split(/\s+/).filter(Boolean);
  if (f.length !== 5 || validateCron(cron) !== null) return null;
  const [mi, hh, dd, mm, dw] = f;
  const d = new Date(after.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1); // 严格晚于 after：秒归零 + 进下一分钟
  const limit = after.getTime() + 400 * 86_400_000;
  // 逗号列表展开（fieldHit 是单原子解析器，不含逗号语义，见 cronMatches 的 every/some 结构）；周日 0/7 双表示与 cronMatches 同口径
  const hit = (spec: string, v: number, base: number) => spec.split(",").some((p) => fieldHit(p, v, base));
  const dowHit = (part: string, v: number) => hit(part, v, 0) || (v === 0 && hit(part, 7, 0));
  while (d.getTime() <= limit) {
    if (!hit(mm, d.getMonth() + 1, 1)) { d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0, 0, 0); continue; } // 月不命中 → 下月 1 号零点
    if (!hit(dd, d.getDate(), 1) || !dowHit(dw, d.getDay())) { d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); continue; } // 日/周不命中 → 明天零点
    if (!hit(hh, d.getHours(), 0)) { d.setHours(d.getHours() + 1, 0, 0, 0); continue; } // 时不命中 → 下个整点
    if (hit(mi, d.getMinutes(), 0)) return new Date(d.getTime());
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

/** 错过判定：存在应触发点 t 满足「上次实际运行 < t ≤ now」→ 返回该触发点（补跑的计划时间），否则 null。
 *  从未运行（lastRunAt 缺席/坏时间戳）按 24h 回看窗取基准——不回看全部历史，防老任务启动风暴。 */
export const MISSED_LOOKBACK_MS = 24 * 3_600_000;
export function missedCronRun(cron: string, lastRunAt: string | undefined, now: Date): Date | null {
  let base = lastRunAt ? new Date(lastRunAt) : new Date(now.getTime() - MISSED_LOOKBACK_MS);
  if (Number.isNaN(base.getTime())) base = new Date(now.getTime() - MISSED_LOOKBACK_MS);
  const t = nextCronRun(cron, base);
  return t && t.getTime() <= now.getTime() ? t : null;
}

export interface MissedPlanItem { name: string; plannedAt?: string }
/** 补跑计划（纯函数）：cron 任务按 missedCronRun 判定；once 任务「已启用且从未运行过」→ 补一次（已运行过的 lastRun 在盘，不重复）。 */
export function planMissedReconcile(tasks: Record<string, SchedTask>, now: Date): MissedPlanItem[] {
  const plan: MissedPlanItem[] = [];
  for (const [name, t] of Object.entries(tasks)) {
    if (!t.enabled) continue;
    if (t.once) { if (!t.lastRun) plan.push({ name }); continue; }
    if (!t.cron) continue;
    const planned = missedCronRun(t.cron, t.lastRun?.at, now);
    if (planned) plan.push({ name, plannedAt: planned.toISOString() });
  }
  return plan;
}

export type RunSchedTask = (name: string, opts?: { catchUp?: boolean; plannedAt?: string }) => Promise<unknown>;
/** 错过补跑编排：顺序执行（每任务最多一次，防风暴），单个失败不阻断后续。run 由装配层注入（channels.runTask）。
 *  once 任务的补跑不带 catchUp 标记——它没有「计划触发点」，是自身的「尽快跑一次」语义。
 *  执行竞态复核：计划在启动时一次性生成，真执行前 60s tick 可能已按同一触发点把任务跑完（taskRunning 已释放，
 *  不会走 skipped 短路）——每个任务执行前重新读取盘上 lastRun 并用 missedCronRun 复核；不再错过（或已删/停用/
 *  once 已运行）则跳过并记 skipped（只记日志与返回值，不写「补跑」history），绝不按过期计划重复执行同一触发点。 */
export async function reconcileMissedTasks(opts: { run: RunSchedTask; now?: Date; tasks?: Record<string, SchedTask>; load?: () => Record<string, SchedTask> }): Promise<{ ran: string[]; skipped: string[] }> {
  const now = opts.now ?? new Date();
  const load = opts.load ?? (() => opts.tasks ?? loadSched()); // 逐任务现读：生产默认每次重读盘上 schedule.json
  const plan = planMissedReconcile(load(), now);
  const ran: string[] = [], skipped: string[] = [];
  for (const m of plan) {
    const t = load()[m.name]; // 复核必须用现值——启动时的旧快照里的 lastRun 可能已被 tick 更新
    let planned: string | undefined;
    const stillMissed = (() => {
      if (!t || !t.enabled) return false;
      if (t.once) return !t.lastRun; // 已运行过的不重复
      const s = missedCronRun(t.cron, t.lastRun?.at, now);
      if (!s) return false;
      planned = s.toISOString(); // 以复核后的最新错过点为准（tick 长任务跨点时可能晚于原计划点）
      return true;
    })();
    if (!stillMissed) {
      skipped.push(m.name);
      console.log(`[sched:${m.name}] 补跑跳过：复核时已不再错过（tick 已跑 / 已停用 / once 已运行 / 任务已删）`);
      continue;
    }
    try {
      await opts.run(m.name, planned ? { catchUp: true, plannedAt: planned } : {});
      ran.push(m.name);
    } catch (e) { console.error(`[sched:${m.name}] 补跑失败：${(e as Error)?.message ?? e}`); }
  }
  return { ran, skipped };
}

/** ExecutionRecord：每次执行一条（任务 id / 计划触发时间 / 实际起止 / ok / 错误摘要 / 是否补跑）。 */
export interface SchedExecRecord { task: string; plannedAt: string; startedAt: string; endedAt: string; ok: boolean; error?: string; catchUp?: boolean }
/** 追加一条执行记录（schedule-history.jsonl，一行一记录）。JSON.stringify 转义换行，单行完整性天然保证（同 audit.log 口径）；
 *  落盘失败只记日志——记录是旁路，不阻断任务执行本身。file 参数供测试注入临时文件。 */
export function appendExecRecord(rec: SchedExecRecord, file: string = SCHED_HIST_FILE): void {
  try {
    mkdirSync(WF_ROOT, { recursive: true });
    appendFileSync(file, JSON.stringify(rec) + "\n"); // O_APPEND 单次 write <4KB：进程内串行追加无交错
  } catch (e) { console.error("[sched] 执行记录落盘失败:", (e as Error).message); }
}
/** 读取最近 N 条执行记录（新→旧，供页面「最近执行」展开）；坏行跳过，文件缺失返回 []。 */
export function readExecRecords(limit = 20, file: string = SCHED_HIST_FILE): SchedExecRecord[] {
  if (!existsSync(file)) return [];
  try {
    const lines = readFileSync(file, "utf8").split("\n").filter((x) => x.trim());
    const out: SchedExecRecord[] = [];
    for (const line of lines.slice(-limit).reverse()) {
      try { out.push(JSON.parse(line) as SchedExecRecord); } catch { /* 坏行跳过 */ }
    }
    return out;
  } catch { return []; }
}

// runTask/startScheduler 依赖 agent 核心（runRole/sessions/withAgentSlot）——留在 kernel 装配层注入，
// 这里只放纯存储与 cron 解析（可单测）。
