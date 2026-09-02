export const STAGES = ["picked", "confirmed", "developing", "done", "cased", "deployed"] as const;
export type Stage = typeof STAGES[number];
export type Ticket = { id: string; stage: Stage; updatedAt: string; worktree?: string; project?: string; alias?: string; sprint?: string; artifacts?: Record<string, unknown> };

export function groupTickets(tickets: Record<string, Ticket>): Record<Stage, Ticket[]> {
  const out = {} as Record<Stage, Ticket[]>;
  STAGES.forEach((s) => { out[s] = []; });
  Object.values(tickets).filter((t) => !t.id.startsWith("sched:")).forEach((t) => out[t.stage].push(t));
  STAGES.forEach((s) => out[s].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
  return out;
}

export const sprintsOf = (tickets: Record<string, Ticket>): string[] =>
  [...new Set(Object.values(tickets).map((t) => t.sprint ?? ""))].sort();

const ACTIONS: Partial<Record<Stage, { to: Stage; label: string; confirm: boolean }>> = {
  picked: { to: "confirmed", label: "确认需求", confirm: true },
  confirmed: { to: "developing", label: "开始开发", confirm: false },
  developing: { to: "done", label: "提交审查", confirm: false },
  done: { to: "cased", label: "生成 Case", confirm: false },
  cased: { to: "deployed", label: "确认部署", confirm: true },
};

export const stageAction = (stage: Stage) => ACTIONS[stage] ?? null;

// 回退：每个阶段的上一阶段（deployed 不可回退）
const PREV_STAGE: Partial<Record<Stage, Stage>> = { confirmed: "picked", developing: "confirmed", done: "developing", cased: "done", deployed: "cased" };
export const prevStage = (stage: Stage) => PREV_STAGE[stage];
