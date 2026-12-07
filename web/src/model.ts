export const STAGES = ["picked", "confirmed", "developing", "done", "cased", "testing", "deployed"] as const;
export type Stage = typeof STAGES[number];
export type Ticket = { id: string; kind?: "requirement" | "risk"; fixLoop?: boolean; stage: Stage; updatedAt: string; worktree?: string; project?: string; alias?: string; sprint?: string; related?: string[]; archived?: boolean; planStart?: string; planEnd?: string; yxStatus?: string; yxAssignee?: string; fixAttempts?: number; artifacts?: Record<string, unknown>; pendingGate?: { stage: Stage; requestedAt: string } };
export type FileChange = { path: string; st: string; add?: number; del?: number };
export type RunStat = { model?: string; inTok?: number; outTok?: number; ms?: number };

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
  cased: { to: "testing", label: "执行测试", confirm: false },
  testing: { to: "deployed", label: "确认部署", confirm: true },
};
// 风险项工单：按钮语义按 kind 分流（标签换、闸门属性换）
const RISK_ACTIONS: Partial<Record<Stage, { to: Stage; label: string; confirm: boolean }>> = {
  picked: { to: "confirmed", label: "确认排查范围", confirm: true },
  confirmed: { to: "developing", label: "开始排查", confirm: false },
  developing: { to: "done", label: "提交定性报告", confirm: false },
  // done = 定性闸门：按钮目标阶段由报告结论决定（CODE/BOTH→回开发修码，INDEX→进复查），advance(t) 里动态覆盖
  done: { to: "cased", label: "按定性处置", confirm: true },
  cased: { to: "testing", label: "上线核验", confirm: false },
  testing: { to: "deployed", label: "确认部署", confirm: true },
};

// 风险票各阶段的「对话」角色：诊断/复查/核验期看 riskbot；定性确认后（done 或回 developing 修码）切 developer
export function chatRoleFor(t: Pick<Ticket, "kind" | "stage" | "fixLoop">): string | undefined {
  if (t.kind !== "risk") return undefined;
  if (t.stage === "developing") return t.fixLoop ? "developer" : "riskbot";
  if (t.stage === "done") return "developer";
  return "riskbot";
}

export const stageAction = (stage: Stage, kind?: Ticket["kind"]) =>
  (kind === "risk" ? RISK_ACTIONS[stage] : ACTIONS[stage]) ?? null;

// 回退：每个阶段的上一阶段（deployed 不可回退）
const PREV_STAGE: Partial<Record<Stage, Stage>> = { confirmed: "picked", developing: "confirmed", done: "developing", cased: "done", testing: "cased", deployed: "testing" };
export const prevStage = (stage: Stage) => PREV_STAGE[stage];
