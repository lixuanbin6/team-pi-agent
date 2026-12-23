// workflow.ts — pi-workflows 配置（workflow.json + roles.json，MR 评审后生效）
import { readFileSync, statSync } from "node:fs";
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
  // G-2 缺陷修复快车道：kind=bug 时的阶段覆盖（复用 risk/light 覆盖节模式）：role/prompt/auto 可覆盖（缺省沿用主配置）；
  // gate 不在覆盖面内——机器闸（review-pass/test-pass）与人工闸永远继承主配置（advance 直读 cfg.gate，覆盖节无 gate 字段）
  bug?: { role?: string; prompt?: string; auto?: boolean };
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
// 断点 #10（复盘发现）：workflow.json/roles.json 缺失时 kernel 直接启动崩溃——缺省回退 bootstrap 模板，
// 坏配置不该炸内核（启动横幅告警 + 使用内置缺省，PUT /workflow 重写即恢复）。
function readJsonOr<T>(file: string, fallback: T, label: string): T {
  try { return JSON.parse(readFileSync(file, "utf8")) as T; }
  catch (e) {
    console.warn(`[workflow] ${label} 读取失败（${(e as Error).message.slice(0, 80)}）——回退 bootstrap 缺省`);
    const boot = join(import.meta.dir, "../../pi-workflows-bootstrap", file.split(WF_ROOT)[1]?.replace(/^\/+/, "") ?? "");
    try { return JSON.parse(readFileSync(boot, "utf8")) as T; }
    catch { return fallback; }
  }
}
export const WORKFLOW: Record<Stage, StageCfg> = readJsonOr(join(WF_ROOT, "workflow.json"), {} as Record<Stage, StageCfg>, "workflow.json");
export const ROLES: Record<string, RoleCfg> = readJsonOr(join(WF_ROOT, "roles.json"), {} as Record<string, RoleCfg>, "roles.json");

// ---------- TODO-v6.2 #1：项目级 workflow 覆盖（projects/<project>/workflow.json 深合并到全局之上） ----------
// 形状与 workflow.json 同（{stage: 覆盖节}）；无覆盖文件 / 无项目 = 全局原样（返回同一引用，行为不变）。

const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** 深合并纯函数（TODO-v6.2 #1）：对象递归、标量与数组直接覆盖（数组整体替换符合覆盖直觉，避免“保留全局尾部”式潜伏雷）；不改任何入参。
 * 未被覆盖的键保留 base 的引用（与全局行为一致：resolveStage/execStage 均不原地改 cfg）。
 * 顶层键合法性（⊆ 全局阶段）由 getWorkflowFor 在读盘后把关——纯函数本身不感知阶段语义。 */
export function deepMergeWorkflow(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override ?? {})) {
    const b = out[k];
    out[k] = isPlainObj(b) && isPlainObj(v) ? deepMergeWorkflow(b, v) : v;
  }
  return out;
}

// mtime 缓存：会话装配/阶段执行每次都来取，文件没动不重读不重合并；mtime 变了（保存/修复）才重来。
const projWfCache = new Map<string, { mtimeMs: number; wf: Record<Stage, StageCfg> }>();

/** 已知项目的生效 workflow：projects/<project>/workflow.json 存在则深合并（项目覆盖全局），否则全局。
 * 奇名防御：带路径分隔符的 project 一律回落全局（不读越界路径）。解析失败回落全局并告警（坏 JSON 不该炸断工单流水线）。 */
export function getWorkflowFor(project?: string): Record<Stage, StageCfg> {
  if (!project || /[\\/]/.test(project) || project.startsWith(".")) return WORKFLOW;
  const file = join(WF_ROOT, "projects", project, "workflow.json");
  let mtimeMs: number;
  try { mtimeMs = statSync(file).mtimeMs; }
  catch { projWfCache.delete(project); return WORKFLOW; } // 无覆盖文件 = 全局（旧项目行为不变）
  const hit = projWfCache.get(project);
  if (hit && hit.mtimeMs === mtimeMs) return hit.wf;
  let override: Record<string, unknown>;
  try { override = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) {
    projWfCache.delete(project);
    console.error(`[workflow] 项目覆盖文件解析失败，回落全局配置 ${file}: ${(e as Error)?.message ?? e}`);
    return WORKFLOW;
  }
  // 阶段门控防线：顶层键必须 ⊆ 全局 WORKFLOW 的阶段键——未知键（伪阶段）会绕过 NEXT/PREV 状态机，
  // 不进合并，console.error 丢弃不静默（配置笔误当场可见）
  const unknownKeys = Object.keys(override).filter((k) => !(k in WORKFLOW));
  if (unknownKeys.length) {
    console.error(`[workflow] 项目覆盖 ${file} 含未知顶层键 ${unknownKeys.join("、")}（非 workflow 阶段）——已丢弃，不进合并`);
    override = Object.fromEntries(Object.entries(override).filter(([k]) => k in WORKFLOW));
  }
  const wf = deepMergeWorkflow(WORKFLOW, override) as Record<Stage, StageCfg>;
  projWfCache.set(project, { mtimeMs, wf });
  return wf;
}

// ponytail: NEXT 正向流转；PREV 反向回退（部署后不可退，review-pass 弹回除外）
// D-3 流程可配置：workflow.json 顶层可带 flows 字段覆盖流转图（缺省用内置表——旧配置向后兼容零变化）。
// 校验规则（PUT /workflow 强制）：键必须是已知 Stage；值必须是 Stage 数组；目标必须在键集合内（不产生悬空阶段）。
export const NEXT: Record<Stage, Stage[]> = {
  picked: ["confirmed"], confirmed: ["developing"], developing: ["done"],
  done: ["cased", "developing"], cased: ["testing"], testing: ["deployed"], deployed: [],
};
export const PREV: Record<Stage, Stage[]> = {
  confirmed: ["picked"], developing: ["confirmed"], done: ["developing"],
  cased: ["done"], testing: ["cased"], deployed: ["testing"], picked: [],
};

const isStage = (v: unknown): v is Stage => typeof v === "string" && v in WORKFLOW;
const sanitizeFlow = (raw: unknown, fallback: Record<Stage, Stage[]>): Record<Stage, Stage[]> => {
  if (!raw || typeof raw !== "object") return fallback;
  const out: Record<string, Stage[]> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isStage(k) || !Array.isArray(v)) continue;
    const targets = v.filter(isStage);
    if (targets.length) out[k as Stage] = targets as Stage[];
  }
  // 补齐缺失阶段（每个阶段必须有 NEXT/PREV 条目——状态机要求全键覆盖）
  return { ...fallback, ...out } as Record<Stage, Stage[]>;
};

/** 生效流转图：workflow.json 顶层 flows 字段覆盖内置缺省（项目级 workflow.json 同样可覆盖——getWorkflowFor 已合并，flows 随之） */
export function getFlowsFor(project?: string): { next: Record<Stage, Stage[]>; prev: Record<Stage, Stage[]> } {
  const wf = getWorkflowFor(project) as Record<Stage, StageCfg & { flows?: { next?: unknown; prev?: unknown } }>;
  const flows = (wf as { flows?: { next?: unknown; prev?: unknown } }).flows;
  return {
    next: sanitizeFlow(flows?.next, NEXT),
    prev: sanitizeFlow(flows?.prev, PREV),
  };
}

// 阶段分流（risk/bug 按 kind、light 按 scale、frontend 按 project.type，四层叠加，短路顺序=优先级 risk > bug > light > frontend > 主配置）：
// - risk 工单优先走 risk 节（风险排查/定性/复查无 bug/light/前端语义——必须全流程）；
// - bug 工单（G-2 缺陷修复快车道）：cfg.bug 覆盖节替换阶段角色与指令（auto 缺省沿用主配置，可显式覆盖）；
//   无 bug 节 = 不短路，继续落 light/frontend/主配置（旧 workflow.json 向后兼容，不能炸）；risk/bug 互斥（同一张票只会是一种 kind），
//   bug 短路在 risk 之后只为防御误配；
// - light 工单：cfg.light 覆盖节替换阶段指令（role/auto 沿用主配置）；无 light 节 = 行为不变（旧 workflow.json 向后兼容）；
//   （light 短路在前：light 前端票 v1 暂回落主配置角色——pin 拆票不产 light 票，两类正交属性暂不叠加，需要时再把 frontend.role 提进 light 短路）
// - project.type=frontend：cfg.frontend 覆盖节替换阶段角色与指令（auto 沿用主配置）；无 frontend 节 = 走主配置（旧配置/后端票行为不变）。
export type TicketKind = "requirement" | "risk" | "bug";
export function resolveStage(kind: TicketKind | undefined, cfg: StageCfg, scale?: TicketScale, projectType?: ProjectType): { role?: string; prompt?: string; auto?: boolean } {
  // risk 工单整体短路：有 risk 节走 risk 节；无 risk 节落主配置（旧行为）——两种情况 light/frontend 覆盖节都不生效
  if (kind === "risk") {
    if (cfg.risk) return { role: cfg.risk.role ?? cfg.role, prompt: cfg.risk.prompt ?? cfg.prompt, auto: cfg.risk.auto ?? true };
    return { role: cfg.role, prompt: cfg.prompt, auto: cfg.auto };
  }
  // G-2 bug 工单：cfg.bug 覆盖节换角色/指令（auto 缺省沿用主配置——bug 档只换阶段指令不动状态机自动性，与 light/frontend 同款）。
  // 无 bug 节不短路：继续落 light/frontend/主配置（bug 票是需求流程变体，旧 workflow.json 向后兼容且前端 bug 票仍能取 fe-developer）。
  // gate 不进覆盖面：done/testing 的机器闸由 advance 直读主配置 cfg.gate，天然继承
  if (kind === "bug" && cfg.bug) return { role: cfg.bug.role ?? cfg.role, prompt: cfg.bug.prompt ?? cfg.prompt, auto: cfg.bug.auto ?? cfg.auto };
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
