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
// F1-1：临时文件 + rename 原子写（对齐 conv-store/saveState 模式）——写中途 kill 不留半截文件，
// 半截 JSON 会让 loadSched 在定时器回调里抛错（tick 已加防崩，但源头不产坏文件才是根治）。
export const saveSched = (t: Record<string, SchedTask>) => { const tmp = SCHED_FILE + ".tmp"; writeFileSync(tmp, JSON.stringify(t, null, 2)); renameSync(tmp, SCHED_FILE); };

export function cronMatches(cron: string, d: Date): boolean {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return false;
  const vals = [d.getMinutes(), d.getHours(), d.getDate(), d.getMonth() + 1, d.getDay()];
  return f.every((p, i) => {
    if (p === "*") return true;
    if (p.startsWith("*/")) return vals[i] % Number(p.slice(2)) === 0;
    return p.split(",").some((x) => Number(x) === vals[i]);
  });
}

/** 本轮巡检该不该跑。once 任务只看 enabled；普通任务看 cron。 */
export function isDue(t: Pick<SchedTask, "enabled" | "once" | "cron">, now: Date): boolean {
  if (!t.enabled) return false;
  if (t.once) return true;
  return cronMatches(t.cron, now);
}

// runTask/startScheduler 依赖 agent 核心（runRole/sessions/withAgentSlot）——留在 kernel 装配层注入，
// 这里只放纯存储与 cron 解析（可单测）。
