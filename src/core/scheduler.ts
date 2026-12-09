// scheduler.ts — 定时任务（收编 launchd ticket_watch；单阶段工作流 + cron 触发）
// cron 解析用极简 5 字段匹配（分 时 日 月 周），足够 */30 与每日场景；不引库
import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT, SCHED_FILE } from "./paths";
import { getCurrentWorkspace } from "./workspace";

export interface SchedTask { name: string; cron: string; role: string; prompt: string; enabled: boolean;
  /** 一次性任务：忽略 cron，下一次巡检即执行，跑完自动 enabled=false。用于「某事件发生后尽快跑一次」的场景（如迭代复盘）。 */
  once?: boolean; title?: string; assignee?: string; planStart?: string; planEnd?: string; status?: string; lastRun?: { at: string; reply: string; ok: boolean }; history?: { at: string; ok: boolean; reply: string }[] }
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

// runTask/startScheduler 依赖 agent 核心（runRole/sessions/withAgentSlot）——留在 kernel 装配层注入，
// 这里只放纯存储与 cron 解析（可单测）。
