export const STAGES = ["picked", "confirmed", "developing", "done", "cased", "testing", "deployed"] as const;
export type Stage = typeof STAGES[number];
export type Ticket = { id: string; kind?: "requirement" | "risk"; scale?: "light" | "full"; fixLoop?: boolean; stage: Stage; updatedAt: string; worktree?: string; project?: string; alias?: string; sprint?: string; related?: string[]; archived?: boolean; planStart?: string; planEnd?: string; yxStatus?: string; yxAssignee?: string; fixAttempts?: number; artifacts?: Record<string, unknown>; pendingGate?: { stage: Stage; requestedAt: string }; fanParent?: string; fanRole?: string };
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

/**
 * G3 工单规模分档：「开始开发」按钮下发给 developer 的开场指令按 scale 分流（与 workflow.json developing.
 * prompt/light.prompt 同口径，双通道下发同一套指令）。
 * - light：不建云效任务——先列实现范围 ask_user 确认，确认后按确认范围直接实现；
 * - full（缺省，向后兼容旧票）：云效父子任务改确认制——起草清单后 ask_user 确认再创建（替换旧「直接创建」指令，
 *   「擅做主张」最大减除项），确认后建任务再编码。
 */
export function devKickoffPrompt(t: Pick<Ticket, "id" | "scale">): string {
  if (t.scale === "light") {
    return `本工单为 light 档（轻量需求，不建云效任务）：\n1) 列出实现范围（改动文件清单 + 每个文件一句话改动点），调 ask_user 工具（问题=范围摘要，选项=[按范围实现, 需要调整]）等我确认——我点按范围实现后你再动手。\n2) 实现范围确认后：find docs/ 定位设计要点（文件名含 ${t.id}），read 理解后按确认范围直接实现；无设计文档时按工单描述实现。light 档不要创建云效父子任务。先回复第 1 步的范围清单。`;
  }
  return `两步任务：\n1) 在云效为本需求起草父任务（开发任务类型）与后端子任务清单（拆分自 docs/ 设计文档）——起草后先不要创建，调 ask_user 工具（问题=父子任务草稿摘要，选项=[确认创建, 需要修改]）等我确认；我点确认创建后你再写入云效。\n2) 云效任务建完后再开始编码：find docs/ 定位设计文档（文件名含 ${t.id}），read 理解后按设计实现。先回复第 1 步的草稿清单。`;
}

// 回退：每个阶段的上一阶段（deployed 不可回退）
const PREV_STAGE: Partial<Record<Stage, Stage>> = { confirmed: "picked", developing: "confirmed", done: "developing", cased: "done", testing: "cased", deployed: "testing" };
export const prevStage = (stage: Stage) => PREV_STAGE[stage];
