// workflow.ts — pi-workflows 配置（workflow.json + roles.json，MR 评审后生效）
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT, workspaceConfigFile } from "./paths";

export type Stage = "picked" | "confirmed" | "developing" | "done" | "cased" | "testing" | "deployed";
/** G3 工单规模分档：light=轻量流程，full=现状（缺省） */
export type TicketScale = "light" | "full";
export interface StageCfg {
  role?: string; auto?: boolean; gate?: "human" | "review-pass" | "test-pass";
  prompt?: string; // 阶段指令：execStage 拼进上下文（此前该字段只躺在 workflow.json 里无人消费）
  risk?: { role?: string; prompt?: string; auto?: boolean }; // 工单 kind=risk 时的阶段覆盖；auto 未显式给视为 true（机器阶段），false = 人工闸门
  light?: { role?: string; prompt?: string }; // G3 scale=light 时的阶段覆盖（复用 risk 节分流模式）：auto 不支持改档——分档只影响 prompt 指令与文档闸，不动状态机/自动性
  frontend?: { role?: string; prompt?: string }; // PLAN-FE-BE-WORKFLOW：project.type=frontend 时的阶段覆盖（复用 risk/light 覆盖节模式）：role/prompt 可覆盖，auto 沿用主配置
}

// project.type（PLAN-FE-BE-WORKFLOW §5A/P2）：workspace.json 的 type 字段（backend|frontend，缺省 backend）。
// 侵入最小：不加票级字段、不改 roles——repo 类型天然是项目属性，读不到/没配一律 backend（旧行为完全不变）。
export type ProjectType = "backend" | "frontend";
export function projectTypeOf(project?: string): ProjectType {
  if (!project) return "backend";
  try {
    const cfg = JSON.parse(readFileSync(workspaceConfigFile(project), "utf8"));
    return cfg.type === "frontend" ? "frontend" : "backend";
  } catch { return "backend"; }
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

// 阶段分流（risk 按 kind、light 按 scale、frontend 按 project.type，三层叠加，短路顺序=优先级）：
// - risk 工单优先走 risk 节（风险排查/定性/复查无 light/前端语义——必须全流程）；
// - light 工单：cfg.light 覆盖节替换阶段指令（role/auto 沿用主配置）；无 light 节 = 行为不变（旧 workflow.json 向后兼容）；
//   （light 短路在前：light 前端票 v1 暂回落主配置角色——pin 拆票不产 light 票，两类正交属性暂不叠加，需要时再把 frontend.role 提进 light 短路）
// - project.type=frontend：cfg.frontend 覆盖节替换阶段角色与指令（auto 沿用主配置）；无 frontend 节 = 走主配置（旧配置/后端票行为不变）。
export type TicketKind = "requirement" | "risk";
export function resolveStage(kind: TicketKind | undefined, cfg: StageCfg, scale?: TicketScale, projectType?: ProjectType): { role?: string; prompt?: string; auto?: boolean } {
  // risk 工单整体短路：有 risk 节走 risk 节；无 risk 节落主配置（旧行为）——两种情况 light/frontend 覆盖节都不生效
  if (kind === "risk") {
    if (cfg.risk) return { role: cfg.risk.role ?? cfg.role, prompt: cfg.risk.prompt ?? cfg.prompt, auto: cfg.risk.auto ?? true };
    return { role: cfg.role, prompt: cfg.prompt, auto: cfg.auto };
  }
  // G3 light 分档：cfg.light 覆盖节替换阶段指令（role/auto 沿用主配置；无 light 节 = 行为不变，向后兼容）
  if (scale === "light" && cfg.light) return { role: cfg.light.role ?? cfg.role, prompt: cfg.light.prompt ?? cfg.prompt, auto: cfg.auto };
  // 前端工单：cfg.frontend 覆盖节（developing → fe-developer 等）；auto 沿用主配置（分流转角色不改变状态机自动性）
  if (projectType === "frontend" && cfg.frontend) return { role: cfg.frontend.role ?? cfg.role, prompt: cfg.frontend.prompt ?? cfg.prompt, auto: cfg.auto };
  return { role: cfg.role, prompt: cfg.prompt, auto: cfg.auto };
}

// G3：light 档阶段上下文补注（execStage 拼进 ctx，效力高于角色系统提示里的对应义务）。
// 当前仅 done 需要——reviewer 的「文档一致性判 FAIL」义务来自角色 prompt，但 light 档设计文档是
// 单文件要点（无 00-04 分册），照全量义务审必然误 FAIL；在此按 scale 豁免该条（一致性发现降级 P2 建议）。
// 测试/编译证据机器闸不豁免（生产与验收分离，与分档无关）。
export function scaleStageNote(scale: TicketScale | undefined, stage: Stage): string {
  if (scale !== "light" || stage !== "done") return "";
  return "【light 档豁免】本工单 scale=light：设计文档为单文件要点（无 00-04 分册），文档一致性不作为 FAIL 判据——发现文档与实现不一致时记 P2 建议，不据此判 FAIL；测试/编译证据要求不变。";
}
