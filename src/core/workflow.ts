// workflow.ts — pi-workflows 配置（workflow.json + roles.json，MR 评审后生效）
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "./paths";

export type Stage = "picked" | "confirmed" | "developing" | "done" | "cased" | "testing" | "deployed";
export interface StageCfg {
  role?: string; auto?: boolean; gate?: "human" | "review-pass" | "test-pass";
  prompt?: string; // 阶段指令：execStage 拼进上下文（此前该字段只躺在 workflow.json 里无人消费）
  risk?: { role?: string; prompt?: string; auto?: boolean }; // 工单 kind=risk 时的阶段覆盖；auto 未显式给视为 true（机器阶段），false = 人工闸门
}
export interface RoleCfg {
  displayName: string; description?: string;
  general?: boolean; // v10 通用角色（无工单语义）：全局对话角色下拉只显示这些；不绑 WORKFLOW 阶段即天然无门控
  tools: (string | { name: string; ask?: boolean })[]; cwd: "$repo" | "$worktree";
  readOnly: boolean; model: string; systemPrompt: string;
  bashAllowlist?: string[]; bashDenylist?: string[];
  skills?: string[]; // 可选：角色技能白名单（缺省=workspace 全量启用，兼容旧配置）
  // 可选：DBX 数据库防线（缺省不配 = 行为不变）。出报告类角色用：{ readOnlySql: true, denyConnections: ["生产","prod"] }
  // 背景：dbx_execute_query 被归为「只读工具」但不拦写 SQL，且连接清单混有生产库——不配就是「名为只读实为可写生产」
  dbx?: { readOnlySql?: boolean; denyConnections?: string[] };
}
export const WORKFLOW: Record<Stage, StageCfg> = JSON.parse(readFileSync(join(WF_ROOT, "workflow.json"), "utf8"));
export const ROLES: Record<string, RoleCfg> = JSON.parse(readFileSync(join(WF_ROOT, "roles.json"), "utf8"));

// ponytail: NEXT 正向流转；PREV 反向回退（部署后不可退，review-pass 弹回除外）
export const NEXT: Record<Stage, Stage[]> = {
  picked: ["confirmed"], confirmed: ["developing"], developing: ["done"],
  done: ["cased", "developing"], cased: ["testing"], testing: ["deployed"], deployed: [],
};
export const PREV: Record<Stage, Stage[]> = {
  confirmed: ["picked"], developing: ["confirmed"], done: ["developing"],
  cased: ["done"], testing: ["cased"], deployed: ["testing"], picked: [],
};

// 风险项工单（kind=risk）按阶段分流角色/指令；需求工单与旧数据（无 kind）走主配置，行为不变
export type TicketKind = "requirement" | "risk";
export function resolveStage(kind: TicketKind | undefined, cfg: StageCfg): { role?: string; prompt?: string; auto?: boolean } {
  // risk 节可显式给 auto（done.risk 的人工闸门 = false）；未显式给的 risk 阶段视为机器阶段 true
  if (kind !== "risk" || !cfg.risk) return { role: cfg.role, prompt: cfg.prompt, auto: cfg.auto };
  return { role: cfg.risk.role ?? cfg.role, prompt: cfg.risk.prompt ?? cfg.prompt, auto: cfg.risk.auto ?? true };
}
