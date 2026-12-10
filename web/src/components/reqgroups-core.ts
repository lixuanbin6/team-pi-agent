// reqgroups.ts — FE-BE 需求聚合卡纯逻辑（对照 WaPi DelegateCard 三表达：行级状态 / 聚合计数 / 实时计时器）
// 数据源：/state 的 related[]（双向关联，连成组）+ busy 列表；fanout 组（fanParent===锚）另经
// GET /fanout?parent= 增强（busy/streaming/started/error——「已中断」第三终态来自这里的 error）。
// 纯函数无副作用，bun test 直测（reqgroups.test.ts）。
import type { Ticket } from "../model";

export type ReqRowStatus = "running" | "done" | "error" | "idle";

export interface FanChildInfo { busy?: boolean; streaming?: boolean; started?: boolean; error?: string; verdict?: string }

export interface ReqRow {
  ticket: Ticket;
  status: ReqRowStatus;
  anchor: boolean;
  fanError?: string;
}

export interface ReqGroup {
  anchorId: string;
  rows: ReqRow[]; // anchor 行恒在首位
  counts: { done: number; running: number; error: number; total: number };
  latest: string; // 组内最新 updatedAt（实时计时器基准）
  fanout: boolean; // 是否为 fanout 拆分组（锚下挂 fanParent 子票）
}

/** related[] 双向边 → 连通分量（只在入参集合内连边，被过滤掉的关联不进组）；size>1 才是「组」 */
export function relatedComponents(tickets: Ticket[]): Ticket[][] {
  const set = new Set(tickets.map((t) => t.id));
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const comps: Ticket[][] = [];
  for (const t of tickets) {
    if (seen.has(t.id)) continue;
    const comp: Ticket[] = [];
    const queue = [t.id];
    seen.add(t.id);
    while (queue.length) {
      const id = queue.shift()!;
      const cur = byId.get(id);
      if (!cur) continue;
      comp.push(cur);
      for (const rid of cur.related ?? []) {
        if (!set.has(rid) || seen.has(rid)) continue;
        seen.add(rid);
        queue.push(rid);
      }
    }
    if (comp.length > 1) comps.push(comp);
  }
  return comps;
}

/** 锚（后端契约锚）选择：fanout 父票 > 被关联入度 > 后端项目 > id 字典序（稳定） */
export function pickAnchor(comp: Ticket[]): Ticket {
  const score = (t: Ticket): number => {
    let s = 0;
    for (const o of comp) if (o.fanParent === t.id) s += 100;
    for (const o of comp) if ((o.related ?? []).includes(t.id)) s += 1;
    if (!/-fe$|front|web/i.test(t.project ?? "")) s += 0.5; // 后端票微弱优先（契约锚惯例）
    return s;
  };
  return [...comp].sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id))[0];
}

const hasVerdict = (t: Ticket, v: string) =>
  Object.values(t.artifacts ?? {}).some((a: any) => a?.verdict === v);

/** 行级状态：error（已中断/审 FAIL）> running（busy/流式）> done（deployed）> idle */
export function rowStatusOf(t: Ticket, busy: string[], fan?: FanChildInfo): { status: ReqRowStatus; fanError?: string } {
  if (fan?.error || hasVerdict(t, "FAIL")) return { status: "error", fanError: fan?.error };
  if (busy.includes(t.id) || fan?.busy || fan?.streaming) return { status: "running" };
  if (t.stage === "deployed") return { status: "done" };
  return { status: "idle" };
}

/** 聚合：入参为已按项目/迭代过滤后的票表；每组锚行首位 */
export function buildReqGroups(tickets: Ticket[], busy: string[] = []): ReqGroup[] {
  const groups: ReqGroup[] = relatedComponents(tickets).map((comp) => {
    const anchor = pickAnchor(comp);
    const fanout = comp.some((t) => t.fanParent === anchor.id);
    const rows: ReqRow[] = [...comp]
      .sort((a, b) => (a.id === anchor.id ? -1 : b.id === anchor.id ? 1 : b.updatedAt.localeCompare(a.updatedAt)))
      .map((t) => {
        const { status, fanError } = rowStatusOf(t, busy);
        return { ticket: t, status, anchor: t.id === anchor.id, fanError };
      });
    const counts = {
      done: rows.filter((r) => r.status === "done").length,
      running: rows.filter((r) => r.status === "running").length,
      error: rows.filter((r) => r.status === "error").length,
      total: rows.length,
    };
    return { anchorId: anchor.id, rows, counts, latest: comp.map((t) => t.updatedAt).sort().at(-1) ?? "", fanout };
  });
  return groups.sort((a, b) => b.latest.localeCompare(a.latest));
}

/** 实时计时器文案：mm:ss（<1h）/ h:mm:ss；负值钳 0 */
export function fmtElapsed(fromIso: string, now: number): string {
  const s = Math.max(0, Math.floor((now - (Date.parse(fromIso) || now)) / 1000));
  const m = Math.floor(s / 60), sec = s % 60;
  if (m < 60) return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  const h = Math.floor(m / 60);
  return `${h}:${String(m % 60).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

// ---------- 按端展示/过滤（批次 3 任务 3.2：所属端=project；消费端=consumers，契约 consumers 同源命名） ----------

const sideKey = (x: string): string => x.trim().toLowerCase().replace(/^hlk-/, ""); // 契约 consumerAliases 同源：hlk-touch ≍ touch

/** 端筛选候选：入参票表里出现过的所属端（project）去重字典序 */
export function sidesOf(tickets: Ticket[]): string[] {
  return [...new Set(tickets.map((t) => t.project ?? "").filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

/** 行是否命中端筛选：未选端=全量；命中=所属端同名 或 consumers 标注本端（含 "*" 全端、hlk- 短别名互通）；旧票无 consumers 字段也能按 project 过滤 */
export function matchSide(t: Pick<Ticket, "project" | "consumers">, side?: string): boolean {
  const s = (side ?? "").trim().toLowerCase();
  if (!s) return true;
  if (sideKey(t.project ?? "") === sideKey(s)) return true;
  const cons = t.consumers ?? [];
  if (cons.includes("*")) return true;
  return cons.some((c) => sideKey(c) === sideKey(s));
}
