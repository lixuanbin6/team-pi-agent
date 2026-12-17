export const STAGES = ["picked", "confirmed", "developing", "done", "cased", "testing", "deployed"] as const;
export type Stage = typeof STAGES[number];
// TEAM-DEPLOY A4：owner（认领/转让，POST /tickets/claim；看板按人筛选）；FE-BE P3：contractStale 契约变更打标
// G-1：deploy = 最近一次发布摘要（GET /state 直接透出，卡片徽标读它；详情走 GET /deploy/:ticketId）
export type DeployState = "running" | "success" | "failure" | "unknown";
export interface DeploySummary { at: string; state: DeployState; adapter: string; target?: string; deployId?: string; environment?: string; detail?: string; url?: string }
export type Ticket = { id: string; kind?: "requirement" | "risk" | "bug"; scale?: "light" | "full"; fixLoop?: boolean; stage: Stage; updatedAt: string; worktree?: string; project?: string; alias?: string; sprint?: string; related?: string[]; consumers?: string[]; archived?: boolean; planStart?: string; planEnd?: string; yxStatus?: string; yxAssignee?: string; fixAttempts?: number; artifacts?: Record<string, unknown>; pendingGate?: { stage: Stage; requestedAt: string }; fanParent?: string; fanRole?: string; owner?: string; contractStale?: boolean; deploy?: DeploySummary; events?: { type: string; at: string; detail: string; state?: string; adapter?: string; deployId?: string; environment?: string }[];
  // P3.1 契约硬闸逃生口：POST /meta {contractWaiver} 设置；GET /state 原样透传（By/At 落盘可追责）；回炉 developing 自动作废
  contractWaiver?: boolean; contractWaiverBy?: string; contractWaiverAt?: string };

/** FE-BE P3：deployed 确认响应带 relatedSummary[]（关联票状态汇总，确认弹窗展示） */
export interface RelatedSummary { id: string; alias?: string; project?: string; stage: Stage; contractStale?: boolean; verdict?: string }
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

/**
 * FE-BE §5B/P2.1：project.type 分流的前端判定（纯前端可用面内，工作区 type 字段无 API——沿用
 * 看板闭环度行的既有仓库名启发式：-fe 后缀 / front / web。仅影响「开始开发」按钮的指令文案与
 * 对话跳转角色；后端 /prompt 不带 role 时按 workspace.json type 权威分流，此处判断错也不会
 * 召唤错角色（只是文案镜像可能不贴），可接受。
 */
export const isFrontendProject = (project?: string): boolean => /-fe$|front|web/i.test(project ?? "");

/**
 * FE-BE P2.1：前端票「开始开发」指令——镜像 pi-workflows-bootstrap/workflow.json developing.frontend
 * 的 prompt 节（与 devKickoffPrompt 同一套双通道镜像模式：后端 execStage 与 UI /prompt 下发同口径，
 * 有单测看护）。前端票 /prompt 不带 role：后端按 project.type 自动落 fe-developer（resolveStage），
 * 显式传 developer 会顶掉分流。
 */
export function feKickoffPrompt(): string {
  return `两步任务（前端工单，不建云效父子任务——云效任务由后端契约锚票统一管理）：\n1) 列出本端实现范围（页面/组件/调用的契约端点清单）。上下文注入了「后端 API 契约」就严格按契约列；未注入（契约未就绪）则只规划页面骨架、路由与交互态并明确说明。调 ask_user 工具（问题=范围摘要，选项=[按范围实现, 需要调整]）请用户确认。\n2) 实现：按确认范围编码；只调用契约里 consumers 含本端的端点，超出契约的诉求先在回复中列出与后端对齐，不得擅自调用。改完跑本仓构建+lint 验证（命令见角色纪律），回复末尾附「✅ 验证」段。先回复第 1 步的范围清单。`;
}

/**
 * P3.1 契约一致性硬闸逃生口的入口条件（前端判定）：
 * done 阶段 + 最近一次审查（done 产物）verdict=FAIL + 失败正文含契约一致性机器闸字样。
 * 数据来源：GET /state 原样透传内核 state——artifacts.done.reply 存审查全文（含 contract.ts 硬闸
 * 追加的「契约一致性硬闸 / 契约外端点」字样；reviewer 正文里的同名词节也可命中）。
 * 局限：reply 落盘截断 2000 字符，机器闸附录拼在正文之后——极端长回复可能被截掉字样，
 * 此时按钮不出现（宁缺勿滥：不让非契约原因的 FAIL 亮出逃生口），只能经对话/产物全文人工判断。
 */
export function contractGateFail(t: Pick<Ticket, "stage" | "artifacts">): boolean {
  if (t.stage !== "done") return false;
  const art = (t.artifacts ?? {}) as Record<string, { verdict?: string; reply?: string }>;
  return art.done?.verdict === "FAIL" && /契约一致性硬闸|契约外端点/.test(art.done?.reply ?? "");
}

// 回退：每个阶段的上一阶段（deployed 不可回退）
const PREV_STAGE: Partial<Record<Stage, Stage>> = { confirmed: "picked", developing: "confirmed", done: "developing", cased: "done", testing: "cased", deployed: "testing" };
export const prevStage = (stage: Stage) => PREV_STAGE[stage];

/**
 * G-1 发布徽标的纯函数展示口径（看板卡片 / 列表行 / 详情弹窗共用；有单测）：
 * - 四种状态各自一个词，不玩进度条——发布是异步长任务，人只关心「还在跑 / 成了 / 砸了 / 不知道」；
 * - running 一律带 ⟳、success 带 ✓、failure 带 ✕、unknown 带 ?（unknown 不是失败也不是成功：
 *   回读超时、队列项过期、发布后端没配目标都会落这里，文案必须诚实，不能诱人当成成功）；
 * - cls 复用既有 verdict-badge 的 pass/fail/doc 配色，不新增 CSS。
 */
export function deployBadgeOf(d: DeploySummary): { label: string; cls: "pass" | "fail" | "doc"; title: string } {
  const env = d.environment ? `环境 ${d.environment}` : "环境未指定";
  const when = d.at ? new Date(d.at).toLocaleString() : "时间未知";
  const tail = [d.adapter ? `适配器 ${d.adapter}` : "", d.deployId ? `发布号 ${d.deployId}` : "", d.detail ?? ""].filter(Boolean).join(" · ");
  if (d.state === "success") return { label: "✓ 已发布", cls: "pass", title: `发布成功：${when}（${env}）${tail ? ` · ${tail}` : ""}` };
  if (d.state === "failure") return { label: "✕ 发布失败", cls: "fail", title: `发布失败：${when}（${env}）${tail ? ` · ${tail}` : ""}` };
  if (d.state === "running") return { label: "⟳ 发布中", cls: "doc", title: `发布进行中：${when} 触发（${env}）${tail ? ` · ${tail}` : ""}` };
  return { label: "? 发布未知", cls: "doc", title: `发布状态未知（回读超时/无法追溯）：${when}（${env}）${tail ? ` · ${tail}` : ""}` };
}
