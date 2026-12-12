// tickets.ts — 工单状态存储（state.json 原子读写 + upsert/pin/meta）
import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { join, resolve as pathResolve } from "node:path";
import { WF_ROOT, STATE_FILE } from "./paths";

export interface FileChange { path: string; st: string; add?: number; del?: number }
export interface RunStat { model?: string; inTok?: number; outTok?: number; ms?: number }

// ---------- G-1 部署编排：工单事件历史 + 最近一次发布摘要 ----------
// Ticket.events：工单自己的轻量事件史（at+detail），与全局 events/ JSONL 台账分工不同——
// 台账是全内核流水（按天滚动 7 天），这里是「这张票身上发生过什么」，随 state.json 长期保存、深度上限截断。
//   stage      = 阶段流转（advance 的唯一入口写入，含回退）
//   recover    = 中断恢复（预留：崩溃后由恢复路径补记，v1 尚无写入点）
//   deploy     = 发布已触发（detail 含 adapter / deployId / 环境）
//   deploy-done= 发布终态（success / failure / unknown，含原因）
export interface TicketEvent {
  type: "stage" | "recover" | "deploy" | "deploy-done";
  at: string;
  detail: string;
  adapter?: string;
  deployId?: string;
  environment?: string;
  state?: string;
}
/** 最近一次发布摘要（看板卡片直接读它，无需再拉 /deploy/:id）：state 只影响徽标，不动 stage */
export interface DeploySummary {
  at: string;
  state: import("./deploy/adapter").DeployState;
  adapter: string;
  target?: string;
  deployId?: string;
  environment?: string;
  detail?: string;
  url?: string;
}
/** 事件史深度上限（只留最近 40 条：state.json 是全量读写，无限长会拖慢每次 advance） */
export const TICKET_EVENTS_MAX = 40;
interface Artifact { at: string; verdict?: "PASS" | "FAIL"; ref: string; reply?: string; changes?: FileChange[]; changesTruncated?: boolean; run?: RunStat; classification?: import("../risk-classification").RiskClassification } // 风险票定性结论（execStage 落产物时解析写入；看板定性闸门优先读字段）
export interface Ticket {
  id: string; stage: import("./workflow").Stage; worktree?: string; project?: string; sprint?: string;
  alias?: string; updatedAt: string; channel?: string; archived?: boolean; planStart?: string; planEnd?: string;
  yxStatus?: string; yxAssignee?: string; related?: string[]; fixAttempts?: number;
  owner?: string; // TEAM-DEPLOY A4：工单 owner（POST /tickets/claim 认领/转让；非 owner 推进仅提示不硬禁）
  kind?: "requirement" | "risk" | "bug"; fixLoop?: boolean; // 风险票：定性后回 developing 修码（UI 对话按钮切 developer）；bug 票（G-2 缺陷修复快车道）：跳过方案分析直达修复→审查→回归
  scale?: "light" | "full"; // G3 工单规模分档：light=轻量流程（不建云效任务/单文件设计要点/免腾讯文档/免文档一致性 FAIL），full=现状（缺省不落盘，向后兼容旧票）
  contractStale?: boolean; // P3 契约变更打标：契约锚的后端票契约段变更后，消费端前端票被打标（回炉 developing 即清除=人工确认已对齐）
  contractWaiver?: boolean; // P3 契约硬闸逃生口：人工经 /meta 确认标记（「契约外端点为有意新增、等后端补契约」）——硬闸不据此 FAIL；回炉 developing 即作废（发 contract-waiver-voided 通知），重进 done 重新判定
  contractWaiverBy?: string; // 逃生口确认人（可追责）；撤除不清除——工单台账保留原确认人
  contractWaiverAt?: string; // 逃生口最近一次设/撤时间
  contractDigest?: string; // 后端票（契约锚）：最近一次「## API 契约」段指纹（sha1 前 16 位，端点/consumers 级，说明文字不敏感）
  contractAt?: string; // 契约指纹最近落盘时间
  fanParent?: string; fanRole?: string; // fanout 拆出的并行子任务标记（GET /fanout 列进度用）
  consumers?: string[]; // 消费端（批次 3 任务 3.2）：哪些前端项目消费本票产物——与契约端点 consumers 标注同源命名（小写项目名/短别名，"*"=全端）；可选，旧票无此字段行为不变
  events?: TicketEvent[]; // G-1：工单事件史（stage/deploy/deploy-done；见 appendTicketEvent）
  deploy?: DeploySummary; // G-1：最近一次发布状态（看板徽标 + GET /deploy/:ticketId 的来源）
  artifacts?: Partial<Record<string, import("./workflow").StageCfg & any>>;
}
export type { Artifact };
interface State { tickets: Record<string, Ticket>; retros?: Record<string, string> }

export const loadState = (): State => {
  if (!existsSync(STATE_FILE)) return { tickets: {} };
  const s = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  // 自愈：键为 "undefined"/无 id 字段的脏工单（来源=入口传 undefined id，如 setTicketMeta("")）——留着会让 /conversations 遍历 500
  const bad = Object.entries(s.tickets ?? {}).filter(([k, v]: [string, any]) => k === "undefined" || !v?.id);
  if (bad.length) { for (const [k] of bad) delete s.tickets[k]; saveState(s); }
  return s;
};
// ponytail: 临时文件+rename 原子替换——loadState/saveState 并发撞半截写入 JSON.parse 会炸（丢全部工单）
export const saveState = (s: State) => { const tmp = STATE_FILE + ".tmp"; writeFileSync(tmp, JSON.stringify(s, null, 2)); renameSync(tmp, STATE_FILE); };
export const upsert = (id: string): Ticket => {
  if (!id || id === "undefined") throw new Error(`无效工单 id（收到 ${JSON.stringify(id)}）`); // 根治：别让 undefined id 再落盘
  const s = loadState();
  if (!s.tickets[id]) {
    // ponytail: __global__ 是对话容器不是工单——不进看板（picked 语义仅内部占位）
    s.tickets[id] = { id, stage: "picked", updatedAt: new Date().toISOString(), ...(id === "__global__" ? { alias: "全局对话" } : {}) };
    saveState(s);
  }
  return s.tickets[id];
};
export const isGlobalTicket = (id: string): boolean => id === "__global__" || id.startsWith("wecom:");

export function pinWorktree(id: string, worktree: string, project?: string): Ticket {
  if (!id || id === "undefined") throw new Error(`无效工单 id（收到 ${JSON.stringify(id)}）`);
  const s = loadState();
  const t = s.tickets[id] ?? { id, stage: "picked" as import("./workflow").Stage, updatedAt: "" };
  t.worktree = pathResolve(worktree); if (project) t.project = project;
  t.updatedAt = new Date().toISOString();
  s.tickets[id] = t; saveState(s);
  return t;
}

export function setTicketArtifact(id: string, stage: string, artifact: Artifact) {
  const s = loadState();
  s.tickets[id]!.artifacts = { ...(s.tickets[id]!.artifacts ?? {}), [stage]: artifact };
  saveState(s);
}

// ---------- G-1：工单事件史写入 ----------
/** 追加一条工单事件（load→push→截断→save 独立一轮：不与调用方的 state 操作共用快照，防互相覆盖）。
 *  未知工单/无效 id 不抛错（事件是旁证，不该中断主流程）——返回 null。 */
export function appendTicketEvent(id: string, ev: TicketEvent): Ticket | null {
  if (!id || id === "undefined") return null;
  const s = loadState();
  const t = s.tickets[id];
  if (!t) return null;
  const list = Array.isArray(t.events) ? t.events : [];
  list.push(ev);
  t.events = list.slice(-TICKET_EVENTS_MAX);
  saveState(s);
  return t;
}

/** 落「最近一次发布」摘要（整体替换：同一工单只关心最新一次；历史在 events 里） */
export function setTicketDeploy(id: string, deploy: DeploySummary): Ticket | null {
  if (!id || id === "undefined") return null;
  const s = loadState();
  const t = s.tickets[id];
  if (!t) return null;
  t.deploy = deploy;
  saveState(s);
  return t;
}

// ---------- TEAM-DEPLOY A4：工单 owner 认领 ----------
/** 认领/转让：target 为空抛错（路由层缺省=当前操作者）。actor 只入审计，不限制谁能认领（软约束，团队互信优先） */
export function claimTicket(id: string, owner: string): Ticket {
  if (!id || id === "undefined") throw new Error(`无效工单 id（收到 ${JSON.stringify(id)}）`);
  const target = String(owner ?? "").trim();
  if (!target) throw new Error("owner 必填（缺省传当前操作者 = 自认领；显式传他人 = 转让）");
  const s = loadState();
  const t = s.tickets[id];
  if (!t) throw new Error(`未知工单 ${id}`);
  t.owner = target;
  t.updatedAt = new Date().toISOString();
  saveState(s);
  return t;
}

/** A4：非 owner 推进提示（纯函数，advance 调用）。软约束——只提示不硬禁，团队小互信为先；事件流可追溯 */
export function ownerNoticeFor(t: { owner?: string }, operator: string): string | null {
  if (!t.owner || !operator || operator === "legacy" || t.owner === operator) return null;
  return `工单当前 owner 是 ${t.owner}，你（${operator}）正在推进——已照常执行（软约束，事件已记录）`;
}

export { join };
