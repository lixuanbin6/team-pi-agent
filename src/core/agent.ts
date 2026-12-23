// agent.ts — P0-c agent 核心：会话生命周期/并发闸/runRole/advance（kernel 收敛为装配层）
// PLAN-v12 E 组工程收尾：看门狗/消息队列/计划卡/工具对齐/云效回写/usage/ask 卡/复盘已拆至 src/core/ 子模块，
// 本文件保留装配（依赖经 createWatchdog/createTicketQueue 显式注入）与编排（runRole/execStage/advance）
// 纯移动自 kernel.ts；SSE 总线接 core/bus，workspace 单例接 core/workspace（getCurrentWorkspace）
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve as pathResolve } from "node:path";
import { execFile } from "node:child_process";
import { WF_ROOT, STATE_FILE, ARTIFACT_DIR, AGENT_DIR, PI_SESSION_DIR, MODELS_FILE, MODELS_CONFIG_FILE, PORT, workspaceConfigFile } from "./paths";
import { ROLES, NEXT, PREV, getWorkflowFor, getFlowsFor, type Stage, type RoleCfg, resolveStage, scaleStageNote, projectTypeOf, type TicketKind, type TicketScale, } from "./workflow";
import { readHistFile, histFile, curSeq, ekey, loadHist, writeHist, appendHist, normalizeHistory, type HistFile } from "./history";
import { loadState, saveState, upsert, pinWorktree, ownerNoticeFor, appendTicketEvent, type Ticket, type Artifact, type FileChange } from "./tickets";
import { ensureWorktree } from "./worktree";
import { cronMatches } from "./scheduler";
import { loadSkillsList } from "./skills";
import { getCurrentWorkspace } from "./workspace";
import { refreshProviderModels } from "./provider-store";
import { emit } from "./bus";
import { authPathFor, currentOperator, isLegacyOperator } from "./auth";
import { audit } from "./audit";
import { runWithTicket } from "./call-context"; // A2 遗留：工单号进共享 ALS，云效写扩展经 globalThis 桥读取用于审计
import { recordOperatorUsage } from "./operator-usage";
import { connectorsForRole, resolvePath, type McpConnector } from "../mcp-config";
import { prefetchGlobalMcpTools } from "../../pi-workflows-bootstrap/extensions/global-mcp";
import { commandAllowed, createSafeBash, createSafeWrite, pickGlobalMcpServers } from "../security";
import { resolveVerdict, gateFailNote, frontendBuildEvidence } from "../stage-verdict";
import { buildFixLoopPrompt, parseClassification } from "../risk-classification";
import { levelsFor, splitModelRef, loadStore, pickModelFromStore } from "../models";
import { contractInjectForTicket, contractConsistencyGate, contractChangeHook, relatedSummaryOf } from "../contract";
import { syncCompactionOverrides } from "./compaction-overrides";
import { maybeCompactBeforeSend, recordCompactionEvent } from "./auto-compact";
import { clearContextHandoff, isContextHandoffText, noteContextHandoff } from "./context-handoff";
export { maybeCompactBeforeSend }; // routes/agent.ts 经 AgentDeps 注入调用（ag.maybeCompactBeforeSend）
import { ProviderPool, parseConcurrency , acquireSlotWithLease } from "../provider-pool";
import { memCfgOf, memSearch, memAdd, shouldRemember, renderMemoryBlock, memoryKindOf, type MemCfg, type MemHit } from "../memory";
import { memoryQueryFor, injectsKnowledgeIndex, knowledgeIndexBlock } from "./memory-inject";
import { memCfgFor } from "./mem0-wiring";
import { isConvId, getConv } from "./conv-store";
// PLAN-v12 E 组工程收尾：能力块拆至子模块（计划卡/工具对齐/看门狗/消息队列/云效回写/usage/ask 卡/复盘）。
// 本文件只留装配与编排：会话状态表在此，拆出模块经显式参数注入依赖，不反向 import 本文件（无环）。
import { parsePlanText } from "./plan-card";
import { applyParsedPlan, markAbortedPlan } from "./plan-store";
import { alignToolDecls, unavailableToolsNote, isGenericGlobalRole, globalRoleBoundaryNote } from "./tool-alignment";
import { createWatchdog } from "./watchdog";
import { createTicketQueue, lastActiveAt } from "./ticket-queue";
import { syncYunxiaoStatus } from "./yunxiao-sync";
import { lastUsageOf, sampleUsage } from "./usage";
import { createAskUserTool, pauseAsksOf } from "./ask-gate";
import { createPlanTools } from "./plan-tools";
import { createProposeYunxiaoBatchTool } from "./propose-batch";
import { createProposeGitlabMergeTool } from "./propose-gitlab-merge";
import {askGateExtension, readDedupExtension, dbxGuardExtension, nacosGuardForRole, loopGuardExtension, runnerRouteGuardExtension } from "./inline-extensions";
import { runnerRouteEnabled } from "./runner-hub"; // 模式 C H1：本机工具路由拦截灰度开关（默认关）
import { enqueueDispatch, dispatchAutoEnabled } from "./dispatcher"; // 模式 C H4：中心派发器（工单进 developing 自动入队，默认关）
import { toolResultSpillForSession } from "./tool-result-spill"; // CC-3：频道会话工具结果落盘（过大只留前 2KB + 文件句柄，全文进 artifacts）
import { bindSessionExtensions } from "./extension-ui"; // PC-1：扩展绑定（session_start/notify/setStatus/confirm→提问卡）——SDK 升级需回归（闸门 scripts/run-integration.sh ext-bind）
import { recordPluginLoadOutcome } from "./plugins"; // PC-2 #1：插件加载失败可见（连败 3 次自动停用）——接入点在 resourceLoader.reload() 后
import { maybeRetro } from "./retro";
// G-1 部署编排 v1：deployed 闸门通过后把「发布执行」收进内核（适配器与编排均在 core/deploy，本文件只调用一处）
// 从 index 出口引入（副作用拉起内置适配器自注册）：否则注册表为空，advance 触发时 adapter not found
// v2（PLAN-DEPLOY-CONFIG-UI）：advance 可带 publish 块（首次发布引导）——校验/落盘/触发均在此收口
import { scheduleDeploy, loadDeployConfig, validatePublishBlock, writePublishBlock, type PublishBlock } from "./deploy/index";
// ---------- 角色会话（边界：工具白名单 × cwd × bash 子命令过滤）----------
export const sessions = new Map<string, AgentSession>();     // key: `${ticketId}:${role}`
export const lastReplyOf = new Map<string, string>();
export const lastErrorOf = new Map<string, string>();
// TEAM-DEPLOY A3：会话创建时的操作者——不同操作者不共用会话（key 各自的模型凭据，防跨用户用他人 key）
const sessionOperator = new Map<string, string>();
// ---------- 拆分模块装配（PLAN-v12 E 组）：能力实现移至子模块，此处显式注入依赖（无模块级互相 import 成环） ----------
// 看门狗：会话表/错误表/SSE 总线注入——强杀路径需 abort+dispose+error/done 终态帧+会话表摘除
const { watchStart, watchTouch, watchStop, watchArm, watchGet, markAborted, isAborted, clearAborted, watchWaitEnter, watchWaitExit } = createWatchdog({ sessions, lastErrorOf, emit });
// 消息队列：仅注入会话表——drainQueue 需判活（会话被看门狗击杀/已重建时剩余消息留队列+WAL，重投不丢）
const { pendingQueue, enqueueQueued, drainQueue, removeQueued, clearQueued, pauseQueue, resumeQueue, isQueuePaused, isDraining, restorePendingFromWal } = createTicketQueue({ sessions });

// —— 拆出模块原导出面保留：kernel/routes/fanout/channels 经 agent 命名空间取用，调用方零改动 ——
export { parsePlanText, planToLines } from "./plan-card";
export type { PlanStepK } from "./plan-card";
export { alignToolDecls, unavailableToolsNote, isGenericGlobalRole, globalRoleBoundaryNote } from "./tool-alignment";
export { watchTouch, watchStop, watchArm, watchGet, markAborted }; // watchGet：路由测试断言看门狗已停（拉列表/无回合命令不误杀）
export { pendingQueue, enqueueQueued, drainQueue, removeQueued, clearQueued, pauseQueue, resumeQueue, isQueuePaused, isDraining, restorePendingFromWal };
export { toImages, saveAttachment, lastActiveAt } from "./ticket-queue";
export type { QueuedMsg } from "./ticket-queue";
export { yxChildCache, syncYunxiaoStatus, autoPairRelated } from "./yunxiao-sync";
export { lastUsageOf } from "./usage";
export { pendingAsks, createAskUserTool } from "./ask-gate";
export { maybeRetro } from "./retro";





// ponytail: 事件 key 带 #seq（路由用）；error/done 兜底帧在 /prompt 处构造时也需要
// 定义已迁到 history.ts（extension-ui 也要用，避免循环 import）；此处 re-export 保持已有 import 不变。
export { ekey };
// ponytail: 频道会话（wecom:*）按通用口径走，不做每轮记忆检索——频道消息是日志查询非项目纠偏
export const isGlobalConv = (key: string) => key === "__global__" || key.startsWith("wecom:") || key.startsWith("sched:");




// ---------- G4 记忆注入治理：框架文字 + 每条日期 + 按角色裁剪 + 续会话/压缩后重注入 ----------
// 构建完整记忆块（role-tuned query + 框架 + 日期渲染，统一走 memory.renderMemoryBlock）。
// 冷启动首条 prompt 与「续会话/压缩后补注」共用，保证两条链路注入形状一致。
export async function buildMemoryBlock(opts: { ticketId: string; roleName: string; project?: string; isGlobal?: boolean }): Promise<string> {
  const ticketId = opts.ticketId;
  const isGlobal = opts.isGlobal ?? (ticketId === "__global__" || ticketId.startsWith("wecom:") || ticketId.startsWith("sched:"));
  const project = opts.project ?? ((): string => {
    try {
      if (isConvId(ticketId)) return getConv(ticketId)?.project ?? getCurrentWorkspace();
      return loadState().tickets[ticketId]?.project ?? getCurrentWorkspace();
    } catch { return getCurrentWorkspace(); }
  })();
  const mc = ((): MemCfg | null => { try { return memCfgOf(join(WF_ROOT, "memory.json"), workspaceConfigFile(project)); } catch { return null; } })();
  if (!mc) return "";
  const { query, limit } = memoryQueryFor(opts.roleName, isGlobal);
  const hits: MemHit[] = await memSearch(mc, query, limit).catch(() => []);
  return renderMemoryBlock(hits);
}

// 补注标记：续会话恢复（冷启动注入被跳过）与 compaction_end（记忆块被压掉）后置位；
// 各 prompt 发送方在发送前经 memoryReinjectPrefix 消费（取走即清），空串=无需补注。
const memoryDirty = new Set<string>();
export const takeMemoryDirty = (key: string): boolean => { const on = memoryDirty.has(key); memoryDirty.delete(key); return on; };
export async function memoryReinjectPrefix(key: string): Promise<string> {
  if (!takeMemoryDirty(key)) return "";
  const ticketId = key.slice(0, key.lastIndexOf(":"));
  const roleName = key.slice(key.lastIndexOf(":") + 1);
  try { return await buildMemoryBlock({ ticketId, roleName }); } catch { return ""; }
}

// G1-H1：cwd 支持 $env:VAR 占位——机器相关绝对路径（如 pi 角色的 dev 仓库）不进仓库配置，
// 由 ~/.pi/workspaces/.env 注入（paths.ts 启动时加载）。未设置或非绝对路径 = 明确报错，不再回落。
function resolveCwdEnv(role: { cwd?: string }): string | undefined {
  if (!role.cwd?.startsWith("$env:")) return undefined;
  const v = process.env[role.cwd.slice(5)] ?? "";
  if (!v.startsWith("/")) throw new Error(`角色 cwd=${role.cwd}：环境变量未设置或非绝对路径（在 ~/.pi/workspaces/.env 配置后重启内核）`);
  return v;
}

function resolveCwd(role: RoleCfg, t: Ticket): string {
  const viaEnv = resolveCwdEnv(role);
  if (viaEnv) return viaEnv;
  if (role.cwd === "$worktree") {
    if (!t.worktree) throw new Error(`工单 ${t.id} 未钉 worktree，写角色拒绝召唤（POST /pin 先钉）`);
    // 并行保护：写角色不允许钉在共享 repo 根（多工单互踩）——必须先 POST /worktree 建独立工作区
    if (!role.readOnly && pathResolve(t.worktree) === pathResolve(join(WF_ROOT, "projects", t.project ?? getCurrentWorkspace(), "repo"))) {
      throw new Error(`并行保护：工单 ${t.id} 的 worktree 是共享 repo 根。请先 POST /worktree {"id":"${t.id}"} 创建独立工作区`);
    }
    return t.worktree;
  }
  // ponytail: 自定义绝对路径（如 pi 角色钉 team-pi-agent 仓库）
  if (role.cwd?.startsWith("/")) return role.cwd;
  // $repo = worktree 所在 repo 根；没钉的用当前项目 repo 兜底
  return t.worktree ? join(t.worktree, "..") : join(WF_ROOT, "projects", t.project ?? getCurrentWorkspace(), "repo");
}

// ---------- 全局并发闸 ----------
// ponytail: per-provider 池（默认 2，AGENT_MAX_CONCURRENT 统一设）；撞 429 把 env 调小即可，按模型再拆等真痛了再说
// 非法值（abc / 0 / 空串 / 负数）回退到默认并告警：原写法此时「有空位」恒为 false，内核照常启动但任务永远排队
const { max: MAX_CONCURRENT, warning: concurrencyWarning } = parseConcurrency(process.env.AGENT_MAX_CONCURRENT, 2);
if (concurrencyWarning) console.error(`[agent] ${concurrencyWarning}`);


// ---------- 空闲会话回收（对齐 Wa IDLE_REAP_THRESHOLD_MS；我们 in-process 无保温窗，默认放宽到 10min，AGENT_IDLE_REAP_MS 可调）----------
export function reapIdleSessions(): string[] {
  const reapMs = Number(process.env.AGENT_IDLE_REAP_MS ?? 600_000);
  const out: string[] = [];
  const now = Date.now();
  for (const [key, s] of [...sessions]) {
    if (s.agent.state.isStreaming) continue;
    if (pendingQueue(key).length) continue; // 队列有活儿不回收
    const last = lastActiveAt.get(key) ?? 0;
    if (last && now - last > reapMs) { disposeSession(key); out.push(key); }
  }
  return out;
}
// ---------- markAgentDirty（对齐 Wa）：roles.json 保存后旧会话仍握旧 systemPrompt/工具——按角色重建 ----------
// 角色配置变更但会话正在流式：不中止（中止会丢掉正在跑的工具/排队消息），标脏等空闲。
// runRole 复用会话前先检查这里：脏了就 dispose 再重建，新 systemPrompt/工具集才真正生效。
export const dirtySessions = new Set<string>();
export function disposeSessionsOfRole(roleName: string, opts?: { skipStreaming?: boolean }): number {
  return disposeSessionsOfRoles([roleName], opts);
}
// F2-2：多角色按名 dispose——技能 toggle 只重建「能看到该技能」的角色会话，不再全量 reloadSessions
// （全量强杀会打断无关工单的流式任务；这里同样遵循 skipStreaming：流式中的标脏，空闲后复用时重建）
export function disposeSessionsOfRoles(roleNames: string[], opts?: { skipStreaming?: boolean }): number {
  const set = new Set(roleNames);
  let n = 0;
  for (const key of [...sessions.keys()]) {
    const roleName = key.slice(key.lastIndexOf(":") + 1);
    if (!set.has(roleName)) continue;
    const s = sessions.get(key);
    if (opts?.skipStreaming && s?.agent.state.isStreaming) { dirtySessions.add(key); continue; }
    disposeSession(key); n++;
  }
  return n;
}


// 并发闸的真身在 src/provider-pool.ts（独立模块，被单测直接覆盖）。这里只负责把事件接到 SSE 总线上。
/** 并发槽排队回调登记：渠道里看不到 UI 的排位，用它在会话里发位次提示。返回取消函数 */
const slotQueueCallbacks = new Set<(key: string, position: number) => void>();
export function onSlotQueue(cb: (key: string, position: number) => void): () => void {
  slotQueueCallbacks.add(cb);
  return () => { slotQueueCallbacks.delete(cb); };
}
// 分发处逐个 try/catch：一个回调抛错不得影响其它回调与并发池（只打日志，事件照常）
function dispatchSlotQueue(k: string, position: number): void {
  for (const cb of slotQueueCallbacks) {
    try { cb(k, position); } catch (e) { console.error(`[agent] onSlotQueue 回调抛错已跳过: ${(e as Error)?.message ?? e}`); }
  }
}
const pool = new ProviderPool({
  maxConcurrent: MAX_CONCURRENT,
  onStart: (k) => emit({ key: ekey(k), type: "queue-start" }),
  onQueue: (k, position) => { emit({ key: ekey(k), type: "queue", position }); dispatchSlotQueue(k, position); },
});
// C3 生产接线（2026-12-17）：经租约路径——fn 执行期 ALS 注入租约，ask_user 挂起让槽/
// 回答重取真正生效（此前直连 pool.acquire，租约机制从未被生产调用）。对外签名不变。
export const withAgentSlot = <T,>(provider: string, fn: () => Promise<T>, key = ""): Promise<T> => acquireSlotWithLease(pool, provider, fn, key);
export const busyList = (): string[] => [...busyTickets, ...[...sessions].filter(([, s]) => s.agent.state.isStreaming).map(([key]) => key.split(":")[0])];
// v7-O4 全局并发仪表快照
export function agentsSnapshot() {
  return { ...pool.snapshot(), busy: [...busyTickets] };
}
// ponytail: dispose 不 abort 会留僵尸生成器（prompt 在飞、SSE 照发 → UI busy 永挂/双思考）；杀会话必先 abort
export function disposeSession(key: string) {
  // 批 1（C1）：销毁前清理挂起提问（取消语义，决策记录保持待答可补答）+ 停看门狗
  pauseAsksOf(key, "[会话已销毁] 停止等待");
  watchStop(key);
  const s = sessions.get(key);
  if (s?.agent.state.isStreaming) { markAborted(key); void s.abort().catch(() => {}); }
  s?.dispose(); sessions.delete(key); lastReplyOf.delete(key); lastErrorOf.delete(key); lastUsageOf.delete(key); dirtySessions.delete(key); sessionOperator.delete(key);
}
/** 按前缀销毁会话（含角色/线变体）：频道会话删除时 id 不带角色，而内存 key 是 id:role[#seq]——精确匹配会漏。
 *  用途：DELETE /convs 删除 wecom:* 频道会话时销毁内存会话，使该用户下一条消息真正开新会话。 */
export function disposeSessionsByPrefix(prefix: string): number {
  let n = 0;
  for (const k of [...sessions.keys()]) if (k.startsWith(prefix)) { disposeSession(k); n++; }
  return n;
}
// ponytail: prompt+终态帧必发——wecom/scheduler 等非 WebUI 路径失败只写 lastErrorOf 不发 SSE，UI busy 永挂；统一走这里
export async function runPromptSafe(key: string, session: AgentSession, text: string, images?: unknown) {
  clearContextHandoff(key); // 新回合：上一回合的「交接稿」标记不带进来（渠道据它把本轮的「无回复」换成提示）
  await maybeCompactBeforeSend(key, session); // 发送前 kernel 轨压缩检查
  try {
    await session.prompt(text, images as any);
  } catch (e: any) {
    const msg = e?.message ?? "prompt failed";
    lastErrorOf.set(key, msg);
    emit({ key: ekey(key), type: "error", message: msg });
  }
  try { await session.waitForIdle(); } catch {}
  emit({ key: ekey(key), type: "done" });
}

/** runRole 包装：工单号进「调用上下文」ALS（runWithTicket），云效写扩展（jiti 独立实例）经 globalThis 桥
 *  读取用于写操作审计（PLAN-TEAM-DEPLOY A2 遗留）；其余行为不变 */
export function runRole(ticketId: string, roleName: string, opts?: { thinking?: string; model?: string }): Promise<{ reply: string; verdict?: "PASS" | "FAIL" }> {
  return runWithTicket(ticketId, () => runRoleInner(ticketId, roleName, opts));
}
async function runRoleInner(ticketId: string, roleName: string, opts?: { thinking?: string; model?: string }): Promise<{ reply: string; verdict?: "PASS" | "FAIL" }> {
  const role = ROLES[roleName];
  if (!role) throw new Error(`未知角色 ${roleName}（roles.json）`);
  // TEAM-DEPLOY A3：操作者在请求上下文里（kernel 注入；频道/定时任务无请求 = legacy 单人模式）。
  // 闭包捕获：subscribe 回调/异步链路里的 usage 归属不再依赖 ALS 存活。
  const op = currentOperator();
  // v11 独立会话（c- 前缀）：不进 state.json——极简工单形状，stage 门控/cwd 走 isGlobal 分支
  const t = isConvId(ticketId)
    ? { id: ticketId, stage: "picked" as Stage, project: getConv(ticketId)?.project, updatedAt: "" }
    : upsert(ticketId);

  // 阶段门控：写角色只在 workflow 绑定阶段可召唤；只读角色全阶段可用
  // ponytail: __global__（不关联工单的对话）无阶段语义 → 跳过阶段门控；cwd 固定当前项目目录
  const isGlobal = isConvId(ticketId) || ticketId === "__global__" || ticketId.startsWith("wecom:");
  // 门控按分流后的绑定关系判：risk 工单的 developing 绑的是 riskbot（risk 节覆盖），developer 只绑需求工单的 developing；
  // 前端工单（project.type=frontend）的 developing 绑 fe-developer（frontend 覆盖节）——绑定判定必须带 projectType，
  // 否则 fe-developer 会因「查不到绑定阶段」绕过阶段门控（PLAN-FE-BE-WORKFLOW P1/P2）
  const kindOf = (t as { kind?: TicketKind }).kind;
  const ptOf = projectTypeOf(t.project);
  // TODO-v6.2 #1：已知项目走项目级覆盖（无覆盖文件 = 全局同一引用，行为不变）
  const wf = getWorkflowFor(t.project);
  const stageBindsRole = (st: Stage) => resolveStage(kindOf, wf[st], (t as { scale?: TicketScale }).scale, ptOf).role === roleName;
  const boundStage = (Object.keys(wf) as Stage[]).find(stageBindsRole);
  if (!isGlobal && !role.readOnly && boundStage && t.stage !== boundStage) {
    throw new Error(`角色 ${roleName} 绑定阶段 ${boundStage}，当前 ${t.stage}，拒绝召唤（工单 ${t.id}）`);
  }

  const cwd = isGlobal
    ? ((): string => { const viaEnv = resolveCwdEnv(role); if (viaEnv) return viaEnv; if (role.cwd?.startsWith("/")) return role.cwd; try { const p = JSON.parse(readFileSync(workspaceConfigFile(t.project ?? getCurrentWorkspace()), "utf8")).path; if (p && existsSync(p)) return p; } catch {} return join(WF_ROOT, "projects", t.project ?? getCurrentWorkspace(), "repo"); })()
    : resolveCwd(role, t);
  const key = `${ticketId}:${roleName}`;
  let session = sessions.get(key);
  // 角色默认模型也必须生效；UI model/thinking 只做会话级覆盖，不写回团队规范
  const store = loadStore(MODELS_FILE);
  // ponytail: model 支持逗号 fallback 链（"glm-5.2:high,glm-5.3-flash:high"）——主模型缺失/下线自动落到下一个（DeepSeek 402 教训）；单串行为不变
  const chain = String(opts?.model ?? role.model).split(",").map((x) => x.trim()).filter(Boolean);
  const desiredThinking = opts?.thinking ?? (chain[0].includes(":") ? chain[0].split(":")[1] : "high");
  // 模型链 fallback 解析在 src/models.ts（pickModelFromStore，纯函数单测覆盖）
  const picked = pickModelFromStore(store, chain, desiredThinking);
  const [roleModelId0] = chain[0].split(":");
  const roleProvider = Object.entries(store).find(([, v]: any) => (v.models ?? []).some((m: any) => m.id === roleModelId0))?.[0] ?? "zai";
  const desiredRef = `${picked.provider}/${picked.id}`;
  const [mProvider = roleProvider, mId] = splitModelRef(desiredRef);
  // A3：key 缺失前置引导——登录操作者要用本人 key，目标供应商没有就明确报错（不再等模型调用 401 难懂）
  if (!isLegacyOperator(op)) {
    const ownAuthPath = authPathFor(op);
    const own = (() => { try { return existsSync(ownAuthPath) ? JSON.parse(readFileSync(ownAuthPath, "utf8")) : {}; } catch { return {}; } })();
    if (!own[mProvider]?.key) throw new Error(`你还没配置 API key：供应商 ${mProvider}（打开 WebUI 供应商页配置后重试；key 按用户隔离，不共用他人凭据）`);
  }
  const levels = levelsFor(store, mProvider, mId);
  if (!levels.includes(desiredThinking)) throw new Error(`模型 ${desiredRef} 不支持思考档位 ${desiredThinking}，可选: ${levels.join("/")}`);
  if (picked.from !== chain[0] && !opts?.model) emit({ key, type: "error", message: `角色默认模型 ${chain[0]} 不可用，已回退到 ${picked.from}` });

  if (session && dirtySessions.has(key)) {
    // 配置变更时正在流式被标脏的会话：现在要复用它了，先重建（旧会话还握着旧 systemPrompt/工具集）
    dirtySessions.delete(key);
    disposeSession(key);
    session = undefined;
  }
  // A3：不同操作者不共用会话——切人即重建（历史经 histFile 保留，只是凭据/上下文会话对象换新）。
  // 对方正流式时不强杀（杀掉会丢它正在跑的任务），报错让后来者稍后再试。
  if (session && sessionOperator.get(key) !== op) {
    if (session.agent.state.isStreaming) throw new Error(`会话正被操作者「${sessionOperator.get(key) || "legacy"}」的任务占用，请稍后再试（不同操作者的模型凭据不共用）`);
    disposeSession(key);
    session = undefined;
  }
  if (session && !session.agent.state.isStreaming) {
    const m = session.modelRuntime.getModel(mProvider, mId);
    if (!m) throw new Error(`模型 ${desiredRef} 不存在（models-store.json）`);
    if (session.agent.state.model.id !== m.id || session.agent.state.model.provider !== m.provider) await session.setModel(m);
    session.setThinkingLevel(desiredThinking as any);
    emit({ key, type: "model", source: "selected", provider: m.provider, model: m.id, thinking: desiredThinking });
  }
  if (!session) {
    const workspaceName = t.project ?? getCurrentWorkspace();
    const wFile = workspaceConfigFile(workspaceName);
    // PC-3（4.9 治理类钩子按角色启用）：按当前角色过滤连接器——roles 空/缺省全角色生效（向后兼容）；
    // 频道（wecom:*）与定时任务（sched:*）会话同走 runRole，按各自绑定角色天然继承同一过滤
    const enabledExtensions = connectorsForRole(wFile, roleName).map((x) => resolvePath(WF_ROOT, x.path));
    // 云效空间配置经环境注入：执行器 yunxiao-exec.ts 读 YUNXIAO_SPACE_CONFIG 作钉死空间兜底
    // （旧 yunxiao-write 扩展已退场；工作区连接器若仍保留同名项，env 注入继续生效，执行器消费）
    const wsCfg = (() => { try { return JSON.parse(readFileSync(wFile, "utf8")); } catch { return {}; } })();
    // G1-A1 mem0 接线：此前 12 处 mem0_search 声明全是死声明（配置变量零注入 → 工具永不注册）。
    // 项目记忆启用时注入 MEM0_SEARCH_CONFIG（mem0-search.ts 工厂入口读 env 决定注册），并把扩展加进本会话加载表。
    // 未启用时显式清空 env（进程级变量，前一个启用项目不能泄给禁用项目）；跨工作区并发首装存在与 YUNXIAO_SPACE_CONFIG 相同的进程级限制。
    const mem0Cfg = memCfgFor(wFile);
    process.env.MEM0_SEARCH_CONFIG = mem0Cfg ? JSON.stringify({ url: mem0Cfg.url, scope: mem0Cfg.scope }) : "";
    if (mem0Cfg) {
      const mem0Ext = join(import.meta.dir, "..", "..", "pi-workflows-bootstrap", "extensions", "mem0-search.ts");
      if (existsSync(mem0Ext)) enabledExtensions.push(mem0Ext);
      else console.error(`[mem0] 项目记忆已启用但扩展文件缺失：${mem0Ext}`);
    }
    if (wsCfg.mcp?.some((x: McpConnector) => x.name === "yunxiao-write" && x.enabled) && wsCfg.yunxiao) {
      // 执行器兜底读取（yunxiao-exec.ts:39）；内核侧路由按工单工作区解析，见 yunxiao-team.resolveYunxiaoConfig。
      // 已知限制：进程级变量，两个 yunxiao 配置不同的工作区【并发】时可能拿到对方空间。
      // 当前生产 40 个工单里 31 个在同一工作区、活跃工单全在同一工作区，不会触发；多团队并发前需改扩展按会话取配置。
      process.env.YUNXIAO_SPACE_CONFIG = JSON.stringify(wsCfg.yunxiao);
    }
    // ponytail: api-test 扩展配置经环境注入（扩展模块顶层读 API_TEST_CONFIG，加载前必须就位）
    if (wsCfg.apiTest && wsCfg.mcp?.some((x: McpConnector) => x.name === "api-test" && x.enabled)) {
      process.env.API_TEST_CONFIG = JSON.stringify(wsCfg.apiTest);
    }
    // generic-mcp：enabled 且带 generic 节的连接器收编为统一 stdio 桥（extension 注册 <name>_list/_call）
    const genericServers = (wsCfg.mcp ?? []).filter((x: McpConnector & { generic?: { command: string; args?: string[] } }) => x.enabled && x.generic)
      .map((x: McpConnector & { generic?: { command: string; args?: string[] } }) => ({ name: x.name, command: x.generic!.command, args: x.generic!.args }));
    if (genericServers.length) process.env.GENERIC_MCP_CONFIG = JSON.stringify(genericServers);
    // 全局 MCP：~/.pi/agent/mcp.json 的 stdio server 接进内核会话（内核会话 noExtensions，pi 自带 mcp 加载器不生效）。
    //   /pi CLI 与内核角色共用同一份配置——dbx 官方 dbx-mcp 只配一处。
    //   GLOBAL_MCP_CONFIG 声明哪些 server；直出哪些工具由配置里的 directTools 名单决定（写类工具不进模型工具表）。
    const globalMcpJson = (() => { try { return JSON.parse(readFileSync(join(AGENT_DIR, "mcp.json"), "utf8")); } catch { return null; } })();
    const globalServers = pickGlobalMcpServers(globalMcpJson);
    // 扩展文件是仓库内源码（pi-workflows-bootstrap/，随 bootstrap 分发），不在运行时 workflows 根下：
  //   以本文件位置推导仓库根——与内核代码同源，不依赖 cwd，也不受 WF_ROOT 隔离的影响
      const globalMcpExt = join(import.meta.dir, "..", "..", "pi-workflows-bootstrap", "extensions", "global-mcp.ts");
    if (globalServers.length && existsSync(globalMcpExt)) {
      process.env.GLOBAL_MCP_CONFIG = JSON.stringify(globalServers);
      await prefetchGlobalMcpTools(); // 失败不抛：对应 server 本轮不注册工具，下次建会话重试
      enabledExtensions.push(globalMcpExt);
    } else if (globalServers.length) {
      console.error(`[global-mcp] 配置了 ${globalServers.length} 个全局 MCP server，但扩展文件缺失：${globalMcpExt}`);
    }
    const allSkills = loadSkillsList(workspaceName);
    // ponytail: 角色 skills 白名单（缺省全量）——logbot 不该看到 yunxiao-defect-pull，技能也是上下文与边界
    // F2-3：同名遮蔽的条目（shadowed:true）仍列出供 UI 展示，但不注入——每个名字只注入生效路径
    const enabledSkills = (role.skills ? allSkills.filter((x) => role.skills!.includes(x.name)) : allSkills)
      .filter((x) => x.enabled && !x.shadowed).map((x) => x.path);
    // ponytail: 工具级 ask 闸门（借鉴 Managed Agents permission_policy: always_ask）——tools 里 {name, ask:true} 的工具调用前弹 ask_user 卡
    const askTools = new Set(role.tools.filter((x: any) => typeof x === "object" && x.ask).map((x: any) => x.name));
    // 引擎轨压缩预算：建会话前同步 compaction.modelOverrides（reserveTokens=0.2×window → 引擎触发点与 kernel 80% 判定重合）。
    // 幂等、失败静默（配置同步不影响建会话）；模型目录运行中被 /providers 更新后也能随下次会话创建跟上。
    syncCompactionOverrides(join(AGENT_DIR, "settings.json"), MODELS_FILE);
    const settingsManager = SettingsManager.create(cwd, AGENT_DIR);
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: AGENT_DIR, settingsManager,
      noExtensions: true,
      additionalExtensionPaths: enabledExtensions,
      additionalSkillPaths: enabledSkills,
      // ponytail: inline extension 唯一职责 = tool_call 拦截（pi SDK 原生 block 机制，不包工具）——工厂实现在 inline-extensions.ts
      // ponytail: read 去重守卫——规范/文档/SKILL 同路径重复 read 直接 block（实测全仓重复读 212 次）；DBX 防线——仅 role.dbx 角色生效，判定在 security.ts
      extensionFactories: [
        ...(askTools.size ? [askGateExtension(key, askTools)] : []),
        loopGuardExtension(key), // C2 配套：同一调用连发 3 次即熔断弹卡授权（2026-12-16 复发修复）
        readDedupExtension(),
        ...(role.dbx ? [dbxGuardExtension(role.dbx)] : []),
        // NACOS 防线（G1-C）：readOnly 角色挂 nacos-guard——nacos_call 透传只放行只读白名单，写类硬拒
        ...nacosGuardForRole(role),
        // 模式 C H1：本机工具路由拦截——TEAM_PI_RUNNER_ROUTE=1 才挂（云端中心开；本机 kernel 不开则零行为变化，
        // exec:"runner" 工具在本机本来就能跑，不能拦自己）。挂上后 exec:"runner" 工具无在线 runner → 结构化拒绝（替代 ENOENT 打转）
        ...(runnerRouteEnabled() ? [runnerRouteGuardExtension(key)] : []),
        // CC-3 频道会话工具结果落盘：wecom:* 会话超过 8KB 只留前 2KB + 落盘文件句柄（Web/工单/定时任务会话不装配，行为不变）
        ...toolResultSpillForSession(key),
      ],
    });
    await resourceLoader.reload();
    // PC-2 #1：插件加载失败可见——paths=本次装配的 additionalExtensionPaths（成功插件清零连败），errors=loader 错误清单；
    // 同一插件连败 3 次 → manifest.enabled=false（缺这行则生产不产数据，插件页永远看不到加载失败）
    recordPluginLoadOutcome(enabledExtensions, resourceLoader.getExtensions().errors);
    // ponytail: tools 兼容两形态——"bash" 字符串 | {name:"bash", ask:true}（调前弹 ask_user 卡）。activeTools 取名字
    const toolNames = (role.tools as any[]).map((x: any) => typeof x === "string" ? x : x.name);
    const constrainedBash = toolNames.includes("bash");
    // ponytail: write → safe_write 同构 bash→safe_bash——readOnly 角色的 write 交给 docs 守卫版（否则 builtin write 无守卫可写任意路径）
    const activeTools = toolNames.map((x) => x === "bash" ? "safe_bash" : x === "write" ? "safe_write" : x);
    // 计划工具恒在工具表：SDK 语义下 customTools 必须名字进 tools 白名单才对模型可见（实测 tools:[find] → active=[find]，custom 被整体排除）
    // ask_user / propose_yunxiao_batch 同理——2026-12-15 核实：未追加导致生产模型一直看不到这两个工具（SDK 探针 + 真实模型双验证）
    activeTools.push("set_plan", "update_step", "ask_user", "propose_yunxiao_batch", "propose_gitlab_merge");
    const modelRuntime = await ModelRuntime.create({ authPath: authPathFor(op), modelsPath: MODELS_CONFIG_FILE, modelsStorePath: MODELS_FILE, refreshOnCreate: false });

    // pi 原生 SessionManager 是上下文真源；瘦 JSON 只保留列表预览/标题
    const hFile = histFile(key, curSeq(key));
    let hf: HistFile = { msgs: [] };
    // 恢复失败不能静默：用户看到的现象是「AI 突然不记得之前聊过什么」，而日志里一个字都没有。
    try { hf = readHistFile(hFile); }
    catch (e) { console.warn(`[session] 历史文件读取失败，按空历史处理 key=${key} file=${hFile}: ${(e as Error)?.message ?? e}`); }
    let sessionManager: SessionManager | undefined;
    if (hf.sessionFile && existsSync(hf.sessionFile)) {
      try { sessionManager = SessionManager.open(hf.sessionFile, PI_SESSION_DIR, cwd); }
      catch (e) { console.warn(`[session] 会话文件打开失败，新建空会话 key=${key} file=${hf.sessionFile}: ${(e as Error)?.message ?? e}`); }
    }
    if (!sessionManager) {
      sessionManager = SessionManager.create(cwd, PI_SESSION_DIR);
      const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      for (const m of normalizeHistory(hf.msgs)) sessionManager.appendMessage((m.who === "user"
        ? { role: "user", content: m.text, timestamp: Date.parse(m.at) || Date.now() }
        : { role: "assistant", content: [{ type: "text", text: m.text }], api: "openai-completions", provider: mProvider, model: mId, usage: zero, stopReason: "stop", timestamp: Date.parse(m.at) || Date.now() }) as any);
      hf.sessionFile = sessionManager.getSessionFile();
      writeHist(key, curSeq(key), hf);
    }
    const hadContext = sessionManager.buildSessionContext().messages.length > 0;
    if (hadContext) memoryDirty.add(key); // G4：续会话恢复——冷启动注入被跳过，下一条 prompt 前补注记忆
    // 进程重启会吞掉 in-flight 工具的结果（toolCall 无 toolResult）。不补结果的话，pi 每次请求
    // 都对缺口注入合成错误 "No result provided"，模型会误判工具通道永久不可用而放弃重试。
    // 扫描全历史找未闭合的 toolCall（中断后可能已追加多条 user 消息，不能只看最后一条）。
    if (hadContext) {
      const ctx = sessionManager.buildSessionContext();
      const answered = new Set<string>();
      for (const m of ctx.messages as any[]) if (m.role === "toolResult") answered.add(m.toolCallId);
      for (const m of ctx.messages as any[]) {
        if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
        for (const b of m.content) {
          if (b.type === "toolCall" && !answered.has(b.id)) {
            sessionManager.appendMessage({ role: "toolResult", toolCallId: b.id, toolName: b.name,
              content: [{ type: "text", text: "[中断] kernel 进程重启，该工具调用的结果已丢失。此错误不代表工具不可用——请重新调用同一工具重试。" }], isError: true, timestamp: Date.now() } as any);
          }
        }
      }
    }
    const { session: s } = await createAgentSession({
      cwd,
      tools: activeTools,
      customTools: [...(constrainedBash ? [createSafeBash(cwd, role)] : []),
        // ponytail: write 出现在工具表且角色带 docs 守卫语义（cwd=$worktree 的 readOnly 角色）→ 换 safe_write 限 docs/ 与知识索引
        ...(toolNames.includes("write") && role.readOnly ? [createSafeWrite(cwd, { docsOnlyRoot: cwd })] : []),
        createAskUserTool(key, {
          // C2：ask_user 挂起期间通知看门狗进入"等待人工输入"态（跳过无进展判死）
          onWaitEnter: () => watchWaitEnter(key),
          onWaitExit: () => watchWaitExit(key),
        }),
        ...createPlanTools(key, emit),
        // 统一决策阶段三：云效批次提案工具（只创建冻结清单记录+弹批准卡，零执行能力）
        createProposeYunxiaoBatchTool(key),
        // GitLab 合并收尾提案（纯净自检+批准卡；push/建 MR/合并仅在批准后由内核执行器）
        createProposeGitlabMergeTool(key, cwd)],
      thinkingLevel: desiredThinking as any,
      resourceLoader,
      modelRuntime,
      sessionManager,
      // 批次 4：显式传 settingsManager——不传则 AgentSession 内部自建（读 ~/.pi/agent），
      // 隔离实例（TEAM_PI_AGENT_DIR 指向副本）时引擎压缩设置（compaction.*）会读错目录
      settingsManager,
    });
    const desiredModel = s.modelRuntime.getModel(mProvider, mId);
    if (!desiredModel) throw new Error(`模型 ${desiredRef} 不存在（models-store.json）`);
    if (s.agent.state.model.id !== desiredModel.id || s.agent.state.model.provider !== desiredModel.provider) await s.setModel(desiredModel);
    emit({ key, type: "model", source: "selected", provider: desiredModel.provider, model: desiredModel.id, thinking: desiredThinking });
    session = s;
    sessions.set(key, s);
    sessionOperator.set(key, op); // A3：记录会话归属（复用前校验，跨操作者不共用凭据）
    // PC-1（PLAN-PLUGIN-CAPABILITY 4.2）：扩展绑定——SDK 无界面模式不会自己做，绑定后 session_start 等
    // 生命周期事件触发、ctx.ui 到达 kernel 通道（notify→SSE、setStatus→状态行、confirm/select→提问卡）。
    // 失败不阻断会话创建：记错误并继续（与扩展加载失败同策略，PC-2 再做可见化）。
    // 帧的线标识由 bindSessionExtensions 内部按 ekey 算（不再由调用方传，防漏传——2026-12-11 「重开后的会话看不到速度胶囊」事故）。
    try { await bindSessionExtensions(key, s); } catch (e) { console.error(`[extensions] 绑定失败 key=${key}: ${(e as Error)?.message ?? e}`); }
    // ponytail: 子代理看门狗（借鉴 Wa-PiAgent）——所有事件都算进展；无进展超档强杀并报 error
    // 档位：工具执行中 20 分钟（mvn 全量编译等长命令）/ 非工具 2 分钟（LLM 流式卡死）
    watchStart(key);
    // ponytail: 事件 key 带 #seq——僵尸线/旧线与新线同前缀，UI startsWith 过滤拦不住 → 精确到线（模块级 ekey() 复用）
    const ekeyLine = ekey(key);
    s.subscribe((e: any) => {
      // B2：工具结束必须把预算切回 2 分钟档。此前只有 start 置 true、无人复位——
      // 一轮里调过一次工具后，模型流静默断掉要等 20 分钟才判死（12-03 事故的同根因变体）。
      if (e?.type === "tool_execution_end") watchTouch(key, false);
      else watchTouch(key, !!(e?.type === "tool_execution_start") || undefined);
      // 压缩事件日志 + 时间戳记录（批次 4 供排障）；SSE 透传给前端（未知类型 UI 忽略，web 不动）
      if (e?.type === "compaction_start" || e?.type === "compaction_end") {
        const rec = recordCompactionEvent(key, e);
        if (rec) { emit({ key: ekeyLine, type: "compaction", event: "end", reason: rec.reason, tokensBefore: rec.tokensBefore, aborted: rec.aborted, at: rec.at }); if (!rec.aborted) memoryDirty.add(key); } // G4：压缩后重注入（记忆块被压掉，防压缩后记忆丢失）
        else emit({ key: ekeyLine, type: "compaction", event: "start", reason: (e as any).reason });
      }
      if (e?.type === "message_end" && e.message?.role === "assistant") {
        const c = e.message.content;
        const text = Array.isArray(c) ? c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n") : String(c ?? "");
        if (text) {
          // 上下文压缩交接稿（见 context-handoff.ts）不是给用户的回复：不记 lastReplyOf（渠道会原样外发；留着还会被上一轮的旧回复顶替）、
          // 不落瘦历史（否则被当上一轮答复发回模型、写进记忆），只记标记供渠道把「（无回复）」换成说得清的提示。
          const handoff = isContextHandoffText(text);
          if (handoff) { lastReplyOf.delete(key); noteContextHandoff(key); console.log(`[agent] ${key} 拦截上下文压缩交接稿（${text.length} 字）：不计为回复、不落历史`); }
          else { lastReplyOf.set(key, text); appendHist(key, "assistant", text); clearContextHandoff(key); }
          // v7-O3：usage 采样（pi SDK 字段名不统一，全兼容——采样逻辑在 usage.ts sampleUsage）+ A3 按操作者归档
          const u: any = (e.message as any)?.usage;
          if (u) {
            const sampled = sampleUsage(lastUsageOf.get(key), e.message);
            lastUsageOf.set(key, sampled);
            recordOperatorUsage(op, { model: sampled.model, inTok: sampled.inTok, outTok: sampled.outTok });
          }
          // 计划卡（Phase 1 数据层）：工具制（set_plan/update_step）为主协议；正文 PLAN 块降级解析（仅显式 done/doing 标记）
          // → 状态机合并落盘 → 结构化 plan 帧。不再猜测推进度（advancePlanK 已删）、不再回合末强制全勾（规格反目标）
          const parsed = handoff ? null : parsePlanText(text); // 交接稿不是答案：不解析计划卡
          if (parsed) {
            try {
              const r = applyParsedPlan(key, parsed);
              if (r?.changed) emit({ key: ekeyLine, type: "plan", plan: r.plan });
            } catch (e: any) { console.error(`[plan] 降级解析写入跳过（历史文件异常）: ${e?.message ?? e}`); }
          }
          // 项目记忆写入：最后一条 user 消息带明确记忆信号才落 mem0（门禁在代码）；fire-and-forget 不阻塞回合
          // G4 写入分级：纠偏（correction）/约定（convention）标签随 metadata 落库（检索透传后注入可见）
          const mc = ((): MemCfg | null => { try { return memCfgOf(join(WF_ROOT, "memory.json"), workspaceConfigFile(t.project ?? getCurrentWorkspace())); } catch { return null; } })();
          if (mc && !handoff) { // 交接稿不是答案：不写记忆
            const userMsgs = loadHist(key).filter((m) => m.who === "user");
            const lastUser = userMsgs[userMsgs.length - 1]?.text ?? "";
            // PLAN-MEMORY-LIFECYCLE C：带 ticket 的工单过程性记忆默认 episodic（工单完结 30 天后可 GC，此前误落 convention）。
            // G4 正则不变：纠偏词仍显式 correction（180 天零召回口径）；其余交给 memAdd 按 ticket 默认 episodic。
            if (lastUser && shouldRemember(lastUser)) memAdd(mc, lastUser, text, key.split(":")[0], memoryKindOf(lastUser) === "correction" ? "correction" : undefined).catch(() => {});
          }
        }
        if (e.message.errorMessage) {
          lastErrorOf.set(key, e.message.errorMessage);
          emit({ key, type: "error", message: e.message.errorMessage });
        } else lastErrorOf.delete(key);
      }
      // SSE：工具调用/思考/增量实时推给 UI（对齐 Hermes 事件流）；key 带 #seq 精确到线
      if (e?.type === "message_start" && e.message?.role === "assistant") emit({ key: ekeyLine, type: "model", source: "response", provider: e.message.provider, model: e.message.model });
      // pi 引擎 auto-retry（429/5xx 指数退避，settings.retry 控制）透传给 UI，不再静默黑盒
      else if (e?.type === "auto_retry_start") emit({ key: ekeyLine, type: "retry", attempt: e.attempt, maxAttempts: e.maxAttempts, delayMs: e.delayMs, message: e.errorMessage });
      else if (e?.type === "auto_retry_end") emit({ key: ekeyLine, type: "retry_end" });
      else if (e?.type === "tool_execution_start") { emit({ key: ekeyLine, type: "tool", name: e.toolName, args: e.args }); }
      else if (e?.type === "message_update") {
        const ev = e.assistantMessageEvent;
        if (ev?.type === "thinking_delta" && ev.delta) emit({ key: ekeyLine, type: "thinking", text: String(ev.delta).slice(0, 300) });
        else if (ev?.type === "text_delta" && ev.delta) emit({ key: ekeyLine, type: "delta", text: String(ev.delta).slice(0, 200) });
      }
      else if (e?.type === "agent_end" || e?.type === "agent_settled") {
      // pi 1.8 破坏面适配：agent_settled 自带 {aborted}。中断收尾（/stop、看门狗强杀、disposeSession）
      // 不当作正常完成——不报 turn 工时、不全勾计划卡；watchStop + done 终态帧照发（UI 解挂优先，重复 done UI 已兼容）
      const aborted = e.type === "agent_settled" ? e.aborted === true : isAborted(key);
      const w = watchGet(key);
      if (!aborted && w) { w.accum += Date.now() - w.last; w.last = Date.now(); }
      const usage = lastUsageOf.get(key);
      if (usage) lastUsageOf.set(key, { ...usage, ms: w?.accum ?? 0 });
      if (!aborted) {
        emit({ key: ekeyLine, type: "turn", elapsedMs: w?.accum ?? 0 });
      } else {
        // 中止收尾（规格 §5.2 中断诚实）：活跃计划置 aborted 并广播——不补勾，已完成步骤保留真实状态
        const ap = markAbortedPlan(key);
        if (ap) emit({ key: ekeyLine, type: "plan", plan: ap });
      }
      // settled 是运行收尾的最后一个事件，本地标记使命完成（下一轮正常收尾不受影响）
      if (e.type === "agent_settled") clearAborted(key);
      watchStop(key); emit({ key: ekeyLine, type: "done" });
    }
    });
    // 角色边界写进首条消息（prompt 层；工具白名单是进程级，双层）。
    // 原生 SessionManager 已恢复上下文时不重复发系统提示
    if (!hadContext) {
      // 工具防呆：角色声明但本工作区没 provider（workspace.json mcp 未启用）→ prompt 只许诺实际可用的，缺的显式告知、日志可查
      const aligned = alignToolDecls(role.tools, session!.getActiveToolNames());
      if (aligned.missing.length) console.log(`[tools] ${key}（${roleName}）声明但本工作区未提供: ${aligned.missing.join("、")}——检查 workspace.json 的 mcp 配置`);
      // G4：记忆注入统一走 buildMemoryBlock（框架文字 + 每条日期 + role-tuned query/limit）
      const memBlock = await buildMemoryBlock({ ticketId, roleName, project: t.project ?? getCurrentWorkspace(), isGlobal });
      // G4 按角色裁剪：知识库全量索引只给开发/分析/审查流；logbot/tester 类不注入（~百行功能指针浪费窗口）
      const kIdx = injectsKnowledgeIndex(roleName)
        ? join(WF_ROOT, "projects", t.project ?? getCurrentWorkspace(), "knowledge", "_index.md")
        : "";
      // G4 遗留（BATCH-EXEC 任务 1.5）：developer/fe-developer 按工单标题/项目过滤知识索引——
      // 无工单上下文=全量（向后兼容）；过滤为空=回退全量并注明，避免开发者拿不到任何知识指针
      const kBlock = kIdx && existsSync(kIdx)
        ? knowledgeIndexBlock(roleName, readFileSync(kIdx, "utf8"), { ticketId, project: t.project ?? getCurrentWorkspace(), title: (t as { alias?: string }).alias ?? "" })
        : "";
      // 计划纪律：模型收尾爱另发“PLAN: 执行计划 / STEP 1 done”，把多步主计划顶成 1/1 或留两张卡——同标题重发才能推进度
      const planDiscipline = "\n计划纪律：如果回复里用了 PLAN:/STEP 计划块，执行中每完成一步必须重发同一标题的完整 PLAN 块，已完成的步骤写 STEP n done，进行中写 STEP n doing；不要另起新标题的计划；收尾把全部步骤标 done。";
      await withAgentSlot(mProvider, () => session!.prompt(isGlobal
        ? `${memBlock}${kBlock}${isGenericGlobalRole(role)
          ? `你是团队智能体助手（通用对话，不关联工单）。帮助用户处理任意问题：答疑、写脚本、分析日志、查资料。需要改代码时先问清仓库路径再动手，遵循目标仓库的规范。${role.tools.length ? `可用工具按角色边界：${aligned.available.join("、")}。${unavailableToolsNote(aligned.missing)}` : ""}`
          : `${role.systemPrompt}\n\n${globalRoleBoundaryNote(role, aligned)}`}${planDiscipline}`
        : `${memBlock}${kBlock}${role.systemPrompt}\n\ncwd=${cwd}（钉定，勿越界）。\nbash 约束：${JSON.stringify(role.bashAllowlist ?? role.bashDenylist ?? "无")}。每次 bash 前自检是否命中约束，不命中就换 read 工具。${unavailableToolsNote(aligned.missing)}${planDiscipline}`));
    }
  }
  lastActiveAt.set(key, Date.now()); // idle reap 活性
  return { reply: lastReplyOf.get(key) ?? "" };
}

// 阶段执行：产物落盘 + verdict 解析
export async function execStage(id: string, stage: Stage): Promise<Artifact> {
  const t = upsert(id);
  const cfg = getWorkflowFor(t.project)[stage]; // TODO-v6.2 #1：已知项目走项目级覆盖（无覆盖文件 = 全局，行为不变）
  // 阶段分流四层叠加：kind=risk 走 risk 节（优先）；kind=bug 走 bug 节（G-2 缺陷修复快车道，无 bug 节回落主配置）；scale=light 走 light 覆盖节（G3 分档）；project.type=frontend 走 frontend 覆盖节；其余走主配置
  const scale = (t as { scale?: TicketScale }).scale;
  const projectType = projectTypeOf(t.project);
  const eff = resolveStage((t as { kind?: TicketKind }).kind, cfg, scale, projectType);
  if (!eff.role) throw new Error(`阶段 ${stage} 无绑定角色`);
  const effPrompt = eff.prompt?.trim();
  const scaleNote = scaleStageNote(scale, stage); // G3：light 档 done 阶段文档一致性豁免条（拼进 ctx）
  // 前序产物全文内联（每份截 6k）——给路径不如给内容，read 还得猜路径
  const prior = Object.entries(t.artifacts ?? {}).flatMap(([st, a]) => {
    if (!a) return [];
    let body = "";
    try { body = readFileSync(a.ref, "utf8").slice(0, 6000); } catch {}
    return [`# 前序产物：${st}${a.verdict ? `（verdict=${a.verdict}）` : ""}\n${body || a.reply || `（内容不可读，见 ${a.ref}）`}`];
  });
  const ctx = [
    `工单 ${id}（类型：${(t as { kind?: TicketKind }).kind === "risk" ? "风险项排查" : (t as { kind?: TicketKind }).kind === "bug" ? "缺陷修复" : "需求"}，规模：${scale ?? "full"}），阶段 ${stage}。`,
    t.worktree ? `worktree: ${t.worktree}` : "",
    ...prior,
    prior.length ? "" : "（无前序产物——本工单跳过了分析，直接按工单号与代码现状推进）",
    // P2.2 定向契约注入：前端工单 developing 阶段拉契约锚（related 后端票）的契约段、按本端 project 过滤注入；
    // 未就绪时注入提示（先做页面骨架）——软依赖语义，不阻断阶段执行
    ...(projectType === "frontend" && stage === "developing"
      ? [`## 后端 API 契约（定向注入，consumers 含本端）\n${await contractInjectForTicket(id).catch((e: any) => `（契约注入失败：${String(e?.message ?? e)}）`)}`]
      : []),
    // P3：带 contractStale 标记的前端票进 done 闸 → 强制 reviewer 重新核对契约（v1 只打标提示，不自动回炉）
    ...((projectType === "frontend" && stage === "done" && (t as { contractStale?: boolean }).contractStale)
      ? [`⚠️ 本票带 contractStale 标记：后端契约在本票开发期间有更新——审查前必须重读最新「## API 契约」段，逐条核对已调用端点并把核对结果写进契约一致性判定节。`] : []),
    effPrompt ? `\n## 本阶段执行指令\n${effPrompt}` : "",
    scaleNote ? `\n## 规模分档补注\n${scaleNote}` : "",
  ].filter(Boolean).join("\n\n");
  // 阶段 prompt 直接用 role.systemPrompt + 上下文；正式 prompt 模板进 pi-workflows/prompts/ 后从这里读
  const key = `${id}:${eff.role}`;
  const { session } = await (async () => {
    await runRole(id, eff.role!); // 复用会话建立逻辑
    return { session: sessions.get(key)! };
  })();
  // 上一次阶段任务可能仍在流（HTTP 断开不中断内核侧 agent）——排队等它跑完再发，不再抛 already processing
  if (session.agent.state.isStreaming) await session.waitForIdle();
  // 本轮开始前清掉同一会话上一轮的回复与错误标记：lastReplyOf 是按会话键跨回合保留的，
  // 不清的话本轮模型报错/空回复时会拿到上一轮的旧回复当结论（线上缺陷：审查无结论却被放行）。
  lastReplyOf.delete(key);
  lastErrorOf.delete(key);
  let promptError = "";
  await maybeCompactBeforeSend(key, session); // 发送前 kernel 轨压缩检查（前序产物全文内联，阶段会话水位涨得最快）
  const memReinject = await memoryReinjectPrefix(key); // G4：续会话/压缩后补注记忆（非 dirty 返回空串）
  await withAgentSlot(session.agent.state.model.provider, () => session.prompt(`${memReinject}${ctx}\n\n执行本阶段职责，产出写入回复。`, { streamingBehavior: "followUp" }).catch((e: any) => { promptError = e?.message ?? String(e); }));
  try { await session.waitForIdle(); } catch (e: any) { promptError ||= e?.message ?? String(e); }
  const reply = lastReplyOf.get(key) ?? "";
  const isGate = cfg.gate === "review-pass" || cfg.gate === "test-pass";
  // 闸门阶段（done / testing）拿不到有效结论一律 FAIL——判定逻辑在 stage-verdict.ts（纯函数 + 单测）
  const resolved = resolveVerdict({ reply, error: lastErrorOf.get(key) ?? promptError }, isGate);
  let verdict = resolved.verdict;
  const failReason = verdict === "FAIL" ? resolved.reason : undefined;
  // v4 §2 机器闸：reviewer 声称 PASS 但测试证据缺失/失败 → 强制 FAIL（生产与验收分离，不信口供信证据）。
  // P1 参数化：前端工单的验证证据是本端构建链（vite/uni 构建成功输出），不要求 mvn 的 Tests run 形态
  let gateNote = "";
  if (verdict === "PASS" && stage === "done" && (t as { kind: TicketKind }).kind !== "risk") {
    const evidenceOk = projectType === "frontend"
      ? frontendBuildEvidence(reply)
      : /Tests run: \d+[^\n]*Failures: 0, Errors: 0/.test(reply) && /BUILD SUCCESS/.test(reply);
    if (!evidenceOk) {
      verdict = "FAIL";
      gateNote = projectType === "frontend"
        ? "\n\n---\n[机器闸] VERDICT 声称 PASS 但缺少前端构建证据（需含本端构建命令的成功输出：built in / BUILD SUCCESS / 构建成功）——自动判 FAIL，请补全验证证据。"
        : "\n\n---\n[机器闸] VERDICT 声称 PASS 但缺少有效测试/编译证据（需含 BUILD SUCCESS 与 Tests run: N, Failures: 0, Errors: 0）——自动判 FAIL，请补全验证证据。";
    }
  }
  // 未获得有效结论被判 FAIL（模型报错 / 空回复 / 没有 VERDICT 行）：把原因写进产物正文
  if (verdict === "FAIL" && failReason) gateNote += gateFailNote(failReason);

  // 结构化改动清单（上限 200 文件）。git 命令走异步：此前用 execSync，单线程的 Bun 在
  // 「git status」「git diff」跑的期间（各 10s 超时）所有 SSE / HTTP / 企微消息全部停摆。
  let changes: FileChange[] = [];
  let changesTruncated = false;
  if (t.worktree && existsSync(t.worktree)) {
    try {
      const run = (args: string[]) => new Promise<string>((res) => {
        execFile("git", args, { cwd: t.worktree, encoding: "utf8", timeout: 10_000, maxBuffer: 32 * 1024 * 1024 }, (err, out) => res(err ? "" : String(out ?? "")));
      });
      // --untracked-files=all：默认的 normal 模式对含未跟踪文件的目录只输出一行「?? docs/」——
      // 新增的文件在改动清单里一个都看不到，审查者看到的是「docs/ 改了」而不是改了哪 20 个文件。
      const [porcelain, numstat] = await Promise.all([run(["status", "--porcelain", "--untracked-files=all"]), run(["diff", "--numstat"])]);
      const addDel = new Map<string, { add?: number; del?: number }>();
      for (const line of numstat.trim().split("\n")) {
        const m = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(line);
        if (m) addDel.set(m[3], { add: m[1] === "-" ? undefined : Number(m[1]), del: m[2] === "-" ? undefined : Number(m[2]) });
      }
      // 注意：先 split 再滤空行——不能 trim 整串（porcelain 首行 " M path" 的前导空格是格式的一部分，
      // trim 掉会让 slice(3) 砍掉路径前两字符：存量缺陷，契约一致性附录是第一个读这些路径的消费方）
      for (const line of porcelain.split("\n")) {
        if (!line.trim()) continue;
        const st = line.slice(0, 2).trim() || "?";
        const path = line.slice(3).replace(/^"|"$/g, "");
        const n = addDel.get(path);
        changes.push({ path, st, ...(n ?? {}) });
      }
      if (changes.length > 200) { changes = changes.slice(0, 200); changesTruncated = true; }
    } catch (e) {
      // 不能静默：采集失败时审查产物里的改动清单为空，看起来就像「没有改动」。
      // 这里只负责让它在日志里可见；把失败标注进产物是另一件事（需要 Artifact 类型和消费方一起改）。
      console.warn(`[exec-stage] git 改动清单采集失败，产物中将没有改动清单 key=${key}: ${(e as Error)?.message ?? e}`);
    }
  }

  // P3.1 契约一致性硬机器闸（P3 遗留升级）：前端票 done 阶段，机器能确定判定时直接改写 VERDICT——
  // 仅当「契约已就绪 + 本票实现调用了契约里不存在的端点路径」判 FAIL（P0）；契约未就绪/需人判断的情形保持软附录语义留给 reviewer；
  // 逃生口 = 工单 contractWaiver 确认标记（有意新增端点、等后端补契约），判定逻辑在 contract.ts contractGateDecision（纯函数 + 单测）
  let contractNote = "";
  if (projectType === "frontend" && stage === "done") {
    try {
      const gate = await contractConsistencyGate(t, changes);
      contractNote = gate.note;
      if (gate.fail && verdict === "PASS") {
        verdict = "FAIL";
        gateNote += "\n\n---\n[机器闸] 契约一致性硬闸：实现调用了契约外端点，自动改写 VERDICT 为 FAIL（逐条依据见下方契约一致性硬闸节）。";
      }
    }
    catch (e: any) { contractNote = `契约一致性附录生成失败（不阻断闸门，请 reviewer 人工核对）：${String(e?.message ?? e)}`; }
  }
  return finishArtifact(id, stage, key, { reply, verdict, gateNote, changes, changesTruncated, contractNote });
}

/** 把阶段产物落盘并登记进 state：正文 + 可选的 verdict + 机器闸说明 + 结构化改动清单 + 契约一致性附录 */
async function finishArtifact(id: string, stage: Stage, key: string, o: { reply: string; verdict?: "PASS" | "FAIL"; gateNote?: string; changes?: FileChange[]; changesTruncated?: boolean; contractNote?: string }): Promise<Artifact> {
  const full = o.reply + (o.gateNote ?? "") + (o.contractNote ? `\n\n---\n${o.contractNote}` : "");
  mkdirSync(join(ARTIFACT_DIR, id), { recursive: true });
  const ref = join(ARTIFACT_DIR, id, `${stage}.md`);
  writeFileSync(ref, full);
  if (o.gateNote) lastReplyOf.set(key, full); // 会话侧看到的也是带说明的全文
  const run = lastUsageOf.get(key);
  const artifact: Artifact = { at: new Date().toISOString(), ref, reply: full.slice(0, 2000) };
  if (o.changes?.length) { artifact.changes = o.changes; artifact.changesTruncated = o.changesTruncated; }
  // 风险票定性结论结构化（5020 实况：CLASSIFICATION 写在第 33 行而非第一行，看板全文搜索只是碰巧能用）。
  // 报告全文在 ref 里；解析失败不阻断（闸门还有正则兜底）。
  try { if (existsSync(artifact.ref)) artifact.classification = parseClassification(readFileSync(artifact.ref, "utf8")) ?? undefined; } catch {}
  if (o.verdict) artifact.verdict = o.verdict;
  if (run && (run.inTok || run.outTok || run.model)) artifact.run = run;
  // 重新 loadState 再写：不要用过期快照整包覆盖（3fcbaad 修过同款丢产物的坑）
  const s = loadState();
  if (!s.tickets[id]) s.tickets[id] = upsert(id);
  s.tickets[id]!.artifacts = { ...(s.tickets[id]!.artifacts ?? {}), [stage]: artifact };
  saveState(s);
  // P3.2 契约变更打标：后端票（契约锚）产物落盘后比对契约段指纹，有变更 → related 前端票打 contractStale + 事件提示
  try {
    const hook = await contractChangeHook(id);
    if (hook?.staleMarked.length) console.log(`[contract] ${id} 契约段变更，已打标消费端前端票：${hook.staleMarked.join("、")}`);
  } catch (e: any) { console.warn(`[contract] ${id} 契约变更检测失败（不阻断）:`, e?.message ?? e); }
  return artifact;
}

// ---------- advance：唯一状态变更入口（门控+钩子）----------
// 防重入：工单级互斥——同工单并发 advance（双击/两人同时推）会双跑 execStage，第二次直接 409 语义拒绝
export const busyTickets = new Set<string>();
// 已注入过产物摘要的会话（进程内一次性）
export const sessionPromptedInjected = new Set<string>();

/** 阶段是否人工闸门（在 WORKFLOW[to] 可用前判定用；advance 里 audit/gate 事件需要）；已知项目走项目级覆盖 */
const cfgGateIsHuman = (to: Stage, project?: string): boolean => getWorkflowFor(project)[to]?.gate === "human";

/**
 * 风险票定性回修：向 developer 会话注入修码指令（入队，不直发）。
 * 结论与报告路径取自 developing 产物；developer 会话由路由层在 advance 后 drain
 * （空闲立即跑，忙碌排队，WAL 兜底）。返回 null = 无定性产物/无 developer 角色（调用方如实降级人工）。
 */
export function queueFixLoopPrompt(id: string): { key: string; msgId: string; prompt: string } | null {
  if (!ROLES.developer) return null;
  const tk = loadState().tickets[id];
  const art = tk?.artifacts?.developing;
  if (!art?.ref || !existsSync(art.ref)) return null;
  const prompt = buildFixLoopPrompt({ id, classification: parseClassification(art.reply ?? ""), reportPath: art.ref });
  const key = `${id}:developer`;
  const msgId = enqueueQueued(key, prompt);
  return { key, msgId, prompt };
}
export async function advance(id: string, to: Stage, confirm = false, opts?: { environment?: string; publish?: PublishBlock }): Promise<Ticket & { artifact?: Artifact; ownerNotice?: string }> {
  if (busyTickets.has(id)) throw new Error(`工单 ${id} 阶段执行中，勿重复推进`);
  busyTickets.add(id);
  try {
  const s = loadState();
  const t = s.tickets[id] ?? upsert(id);
  const flows = getFlowsFor(t.project); // D-3：流转图可配置（workflow.json flows 覆盖内置缺省）
  const backward = flows.prev[t.stage]?.includes(to);
  if (!flows.next[t.stage]?.includes(to) && !backward) throw new Error(`非法流转: ${t.stage} → ${to}（工单 ${id}）`);
  // TEAM-DEPLOY A2：操作者入审计（含人工闸确认）；确认事件进事件流（gate 类型，activity 台账可查）
  const operator = currentOperator();
  audit(operator, "advance", id, `${t.stage} → ${to}${confirm ? "（confirm）" : ""}${backward ? "（回退）" : ""}`);
  if (cfgGateIsHuman(to, t.project) && confirm) emit({ key: `${id}:system`, type: "gate", operator, action: "confirm", stage: to, from: t.stage, at: new Date().toISOString() });
  // TEAM-DEPLOY A4：非 owner 推进——仅提示不硬禁（软约束），事件流记录（gate 事件）+ 响应带 ownerNotice
  const ownerNotice = ownerNoticeFor(t, operator);
  if (ownerNotice) emit({ key: `${id}:system`, type: "gate", operator, action: "advance-as-non-owner", stage: to, owner: (t as { owner?: string }).owner, at: new Date().toISOString() });
  const cfg = getWorkflowFor(t.project)[to];
  // 回退：退回的人工闸门阶段不需要 confirm（它本来就是往安全方向走）；回退不跑 execStage
  if (backward) {
    const st = loadState();
    const tk = st.tickets[id]!;
    // 风险票定性确认（done）后回 developing = 进入 CODE 修复循环：打标记，UI「对话」按钮据此切开发者
    if ((tk as { kind?: TicketKind }).kind === "risk" && to === "developing") {
      (tk as { fixLoop?: boolean }).fixLoop = true;
      // 自动注入修码指令（5019 实况：人工发指令撞上忙碌会话报 "Agent is already processing"，注入丢失）。
      // 入队而非直发：developer 空闲则立即跑，忙碌则本轮结束按序发出（WAL 兜底，重启不丢）。
      const injected = queueFixLoopPrompt(id);
      if (injected) emit({ key: `${id}:developer`, type: "queue", position: 1, fixLoop: true });
      console.log(`[fixLoop] ${id} 定性回修：${injected ? "已入队 developer 修码指令" : "无定性报告，未注入（人工介入）"}`);
    }
    tk.stage = to; tk.updatedAt = new Date().toISOString(); saveState(st);
    // G-1：工单事件史（回退也记——「这张票身上发生过什么」要能回溯，不只正向流转）
    appendTicketEvent(id, { type: "stage", at: tk.updatedAt, detail: `${t.stage} → ${to}（回退）${operator && operator !== "legacy" ? ` · ${operator}` : ""}` });
    return ownerNotice ? { ...tk, ownerNotice } : tk;
  }
  if (cfg?.gate === "human" && !confirm) throw new Error(`阶段 ${to} 是人工闸门，需 confirm:true`);
  // v2 发布配置：deployed 确认带 publish 块 → 校验挡在状态变更之前（kernel 兜底，路由层已前置校验一次；
  // 抛错由路由层转 400——此时 stage 尚未推进、workspace.json 未落盘，不会出现「已 deployed 但发布配置是错的」）
  if (to === "deployed" && opts?.publish) {
    const pv = validatePublishBlock(loadDeployConfig(), opts.publish);
    if (!pv.ok) throw new Error(pv.error);
  }

  // 闭环补齐：picked 阶段的分析发生在对话里（不走 execStage），过人工闸门前把 analyst 会话成果落成 artifact
  // ponytail: 只补 picked（developing 的入口产物）；优先 lastReplyOf（本轮），无则回捞 analyst 历史里最后一条长回复
  if (cfg?.gate === "human" && to === "confirmed" && !loadState().tickets[id]?.artifacts?.picked) {
    const akey = `${id}:analyst`;
    let reply = lastReplyOf.get(akey);
    // analyst 现在可写：优先从 worktree docs/ 找 analyst 已写入的设计文档（比会话回复更结构化）
    const wtDir = s.tickets[id]?.worktree;
    if (!reply && wtDir) {
      try {
        const docsDir = join(wtDir, "docs");
        for (const vdir of readdirSync(docsDir).sort().reverse()) {
          const vpath = join(docsDir, vdir);
          const cands = readdirSync(vpath).filter((f) => f.includes("设计") || f.includes("设计要点")).sort().reverse();
          for (const c of cands) {
            const p = join(vpath, c);
            const t = readFileSync(p, "utf8");
            if (t.length > 500) { reply = t; break; }
          }
          if (reply) break;
        }
      } catch {}
    }
    if (!reply) {
      // 进程重启/切换线后 lastReplyOf 丢失 → 从会话历史回捞最长的 assistant 回复（分析产出一般最长）
      try {
        const sess = sessions.get(akey);
        if (sess) {
          const msgs = sess.sessionManager.buildSessionContext().messages as any[];
          for (const m of [...msgs].reverse()) {
            if (m.role !== "assistant") continue;
            const t = Array.isArray(m.content) ? m.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n") : "";
            if (t.length > 500) { reply = t; break; }
          }
        }
      } catch {}
    }
    if (reply) {
      mkdirSync(join(ARTIFACT_DIR, id), { recursive: true });
      const ref = join(ARTIFACT_DIR, id, "picked.md");
      writeFileSync(ref, reply);
      const s2 = loadState();
      s2.tickets[id]!.artifacts = { ...s2.tickets[id]!.artifacts, picked: { at: new Date().toISOString(), ref, reply: reply.slice(0, 2000) } };
      saveState(s2);
      // 设计文档落 worktree docs/<工单号>/（按工单号寻址，通用；MR 一起提交）
      const wt = s2.tickets[id]!.worktree;
      if (wt && existsSync(wt)) {
        const docDir = join(wt, "docs", id);
        const docFile = join(docDir, `${id}-设计要点.md`);
        if (!existsSync(docFile)) {
          mkdirSync(docDir, { recursive: true });
          writeFileSync(docFile, reply);
        }
      }
      // P3.2：契约锚的 picked 产物也可能带契约段（分析直出）——落盘即比对指纹（首次落基线，不触发打标）
      try { const hook = await contractChangeHook(id); if (hook?.staleMarked.length) console.log(`[contract] ${id} picked 产物契约变更，已打标：${hook.staleMarked.join("、")}`); } catch {}
    }
  }

  // 风险项工单：诊断完成（developing）后预建 worktree（hotfix 分支）——done 闸门确认 CODE 后可直接开工，不用回 picked 补环境
  const kindRisk = (loadState().tickets[id] as { kind?: TicketKind } | undefined)?.kind === "risk";
  if (kindRisk && to === "done") { try { ensureWorktree(id); } catch (e) { console.error(`[advance] risk 工单 ${id} 预建 worktree 失败（不阻断）:`, (e as Error).message); } }
  // 分流后的阶段配置：risk 工单的诊断/复查/核验是机器阶段（risk 节即视为 auto），需求/bug 工单维持 workflow.json 的 auto 语义（bug 节可显式覆盖，缺省沿用主配置）；
  // scale=light 只换指令不动自动性（G3）；project.type=frontend 换角色/指令同样不动自动性（frontend 覆盖节）
  const tkNow = loadState().tickets[id]!;
  const effTo = resolveStage((tkNow as { kind?: TicketKind }).kind, cfg, (tkNow as { scale?: TicketScale }).scale, projectTypeOf(tkNow.project));
  if (effTo.auto && effTo.role) {
    const artifact = await execStage(id, to);
    if ((cfg.gate === "review-pass" || cfg.gate === "test-pass") && artifact.verdict === "FAIL") {
      return ownerNotice ? { ...t, artifact, ownerNotice } : { ...t, artifact }; // 判 FAIL 不前移（stage 保持原阶段）：调用方看 verdict 自行回退/修复后重推
    }
  }
  // 修 read-modify-write 覆盖坑（5019 实测）：execStage 内部已 loadState/saveState 登记产物，
  //   这里若用 execStage 前的旧快照整包 saveState，会把刚登记的 artifacts 覆盖回旧值（UI/定性闸门读不到报告）。
  //   落 stage 前必须重新 loadState，只改 stage/updatedAt 两个键。
  const st2 = loadState();
  st2.tickets[id]!.stage = to; st2.tickets[id]!.updatedAt = new Date().toISOString(); saveState(st2);
  const stageEventAt = st2.tickets[id]!.updatedAt; // 事件时间 = 落阶段时间（下面末尾统一 append，避开 st2 旧快照整包覆盖）
  // N6: 企微通知（WECOM_WEBHOOK 存在时推送阶段完成消息）
  if (process.env.WECOM_WEBHOOK) {
    const hook = process.env.WECOM_WEBHOOK;
    const v = st2.tickets[id]!.artifacts?.[to]?.verdict;
    fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ msgtype: "text", text: { content: `[pi-agent] ${id} → ${to}${v ? ` (${v})` : ""}` } }) }).catch(() => {});
  }
  // v7-F6：云效状态同步（复用既有单字段直写；失败不回滚本地，emit 供看板黄点）
  const YX_FLOW: Partial<Record<Stage, string>> = { confirmed: "进行中", done: "已完成", deployed: "已完成" };
  const yxTo = YX_FLOW[to];
  if (yxTo && /^HLKCRM-/.test(id)) {
    syncYunxiaoStatus(id, yxTo).then((r) => {
      emit({ key: `${id}:system`, type: "yunxiao-sync", ok: r.ok, to, status: yxTo, message: r.message });
      if (r.ok) { const s3 = loadState(); if (s3.tickets[id]) { s3.tickets[id]!.yxStatus = yxTo; saveState(s3); } }
    }).catch(() => {});
  }
  // v7-F7：deployed 清回修计数
  if (to === "deployed") { st2.tickets[id]!.fixAttempts = 0; saveState(st2); }
  // v7-F8：迭代全 deployed → 一次性复盘任务
  if (to === "deployed") maybeRetro(st2);
  // v7-F9：deployed 后知识回写 mem0（克制：只写完成摘要，不改 _index.md）
  if (to === "deployed") {
    const mc = ((): MemCfg | null => { try { return memCfgOf(join(WF_ROOT, "memory.json"), workspaceConfigFile(st2.tickets[id]!.project ?? getCurrentWorkspace())); } catch { return null; } })();
    if (mc) {
      const digest = Object.entries(st2.tickets[id]!.artifacts ?? {}).map(([k, v]: [string, any]) => `${k}: ${(v?.reply ?? "").slice(0, 400)}`).join("\n").slice(0, 2000);
      // PLAN-MEMORY-LIFECYCLE C：发布摘要就是典型 episodic（工单完结 30 天后可 GC）。此前 metadata.ticket 误存项目名、
      // kind 误标 convention——GC 永远解析不到完结状态；现在带真实工单号 + 未显式指定 kind → memAdd 默认 episodic。
      memAdd(mc, `完成工单 ${id}`, digest || `工单 ${id} 已部署`, id).catch(() => {});
    }
  }
  if (to === "deployed") saveState(st2);
  // G-1：工单事件史（stage 类型：at+detail，与 deploy/deploy-done 同一条时间线）。
  // 位置纪律：必须在所有 `saveState(st2)` 之后——st2 是 execStage 后的快照，后面几处整包 saveState(st2)
  // 会把这里刚 append 的 events 覆盖回旧值（同上面「修 read-modify-write 覆盖坑」的坑，一次栽过就别再栽）。
  appendTicketEvent(id, { type: "stage", at: stageEventAt, detail: `${t.stage} → ${to}${confirm ? "（人工确认）" : ""}${operator && operator !== "legacy" ? ` · ${operator}` : ""}` });
  // G-1 部署编排 v1：deployed 人工闸门通过后，把「发布执行」收进状态机（人拍板的决策已在弹窗里完成：confirm + 环境）。
  // 未配置 deploy.json 的 adapter / 该 project 无目标映射 → scheduled:false，一个字节都不写（行为同现状）。
  // 非阻塞：触发 + 轮询都在后台跑，advance 的响应不等发布结果（发布是分钟级长任务）。
  if (to === "deployed") {
    const tkD = st2.tickets[id]!;
    // v2 首次发布引导：confirm 带 publish 块 → 先落 workspace.json（写前重读+原子写+审计）再按 publish 触发；
    // 不带 publish → scheduleDeploy 自行读项目 publish 块（已有块=按既有触发；无块=现状不触发、零副作用）
    if (opts?.publish) writePublishBlock(tkD.project ?? getCurrentWorkspace(), opts.publish);
    const plan = scheduleDeploy({ ticketId: id, project: tkD.project, environment: opts?.environment });
    if (plan.scheduled) console.log(`[deploy] ${id} 已按闸门确认触发发布（环境=${opts?.environment ?? "未指定"}），后台回读发布状态`);
  }
  // F2：进入 developing 时 worktree 是共享 repo 根 → 自动建独立 worktree（并行保护前置，不弹回用户）
  if (to === "developing") {
    const s4 = loadState();
    const tk = s4.tickets[id]!;
    // P3.2：前端票回炉 developing = 人工确认与最新契约对齐 → 清除 contractStale / contractWaiver（看板警示随之摘除；逃生口作废，重进 done 时硬闸重新判定）
    const tkc = tk as { contractStale?: boolean; contractWaiver?: boolean };
    if ((tkc.contractStale || tkc.contractWaiver) && projectTypeOf(tk.project) === "frontend") {
      const hadWaiver = Boolean(tkc.contractWaiver);
      tkc.contractStale = undefined; tkc.contractWaiver = undefined; saveState(s4);
      // 不静默撕毁人工决定（审查意见 3）：逃生口随回炉作废必须发通知留痕——重进 done 硬闸会重新判定，确认人需重新确认
      if (hadWaiver) emit({ key: `${id}:system`, type: "gate", operator, action: "contract-waiver-voided", stage: to, ticket: id, at: new Date().toISOString(), message: `⚠️ 逃生口已作废：工单 ${id} 回炉 ${to}，此前人工确认的 contractWaiver（契约外端点放行）已清除——重进 done 时契约硬闸将重新判定，请确认人重新评估并再次确认` });
    }
    const sharedRepo = join(WF_ROOT, "projects", tk.project ?? getCurrentWorkspace(), "repo");
    if (tk.worktree && pathResolve(tk.worktree) === pathResolve(sharedRepo)) {
      // 自调用固定走 127.0.0.1：内核默认只绑回环，不依赖 localhost 的解析结果（也不受 TEAM_PI_BIND 影响）
      try { await fetch(`http://127.0.0.1:${PORT}/worktree`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) }); } catch {}
    }
    // 模式 C H4：工单进 developing 且派发自动入队开（TEAM_PI_DISPATCH_ENABLED + TEAM_PI_DISPATCH_AUTO 双闸）→ 自动入队。
    // 同票同阶段已有在途派发会抛 locked——回炉 developing 属预期场景，静默吞掉（已有在途 = 无需重复入队）；
    // 其余失败只告警不阻断推进（派发是旁路增强，不能卡住工单状态机）。
    if (dispatchAutoEnabled()) {
      // D-5 边界：本机模式项目（登记表有）→ 派发任务包（Pi Desk 本地循环执行，个人 key 直连模型）；
      // 云端模式项目 → 旧路径（labels 缺省 bash——云端执行）。
      let labels: string[] | undefined;
      try {
        const { getRegistered } = require("./projects-registry") as { getRegistered: (n: string) => unknown };
        if (getRegistered(tk.project ?? "")) labels = ["task-package"];
      } catch { /* 登记表读不到按旧路径 */ }
      try { const task = enqueueDispatch(id, { stage: "developing", ...(labels ? { labels } : {}) }); console.log(`[dispatch] ${id} developing 已自动入队（${task.id}${labels ? " task-package" : ""}）`); }
      catch (e) { if ((e as { code?: string })?.code !== "locked") console.warn(`[dispatch] ${id} 自动入队失败（不阻断）:`, (e as Error)?.message); }
    }
  }
  const s5 = loadState();
  const ret = { ...s5.tickets[id]!, ...(cfg?.auto ? { artifact: s5.tickets[id]!.artifacts?.[to] } : {}), ...(ownerNotice ? { ownerNotice } : {}) };
  // P3.3 部署就绪提醒：deployed 闸确认时附 related[] 组内各票状态汇总（软提醒数据面，UI 决定怎么展示）
  const out = to === "deployed" ? { ...ret, relatedSummary: relatedSummaryOf(id) } : ret;
  return out as typeof ret & { relatedSummary?: ReturnType<typeof relatedSummaryOf> };
  } finally { busyTickets.delete(id); }
}



// v7-F7：一键回修——机器装弹药，人扣扳机（不做无监督循环）
export async function repairTicket(id: string): Promise<{ ok: boolean; attempts: number; message: string }> {
  const s = loadState();
  const t = s.tickets[id];
  if (!t) throw new Error(`工单 ${id} 不存在`);
  const fails = Object.entries(t.artifacts ?? {}).filter(([, a]: [string, any]) => a?.verdict === "FAIL");
  if (!fails.length) throw new Error("无 FAIL 产物，无需回修");
  const attempts = t.fixAttempts ?? 0;
  if (attempts >= 2) throw new Error("回修次数已用完（2/2），请人工处理");
  if (t.stage !== "developing") {
    if (getFlowsFor(t.project).prev[t.stage]?.includes("developing")) await advance(id, "developing", true);
    else if (t.stage === "cased") { await advance(id, "done", true); await advance(id, "developing", true); }
    else throw new Error(`当前阶段 ${t.stage} 不支持一键回修`);
  }
  const s2 = loadState();
  s2.tickets[id]!.fixAttempts = attempts + 1;
  s2.tickets[id]!.updatedAt = new Date().toISOString();
  saveState(s2);
  const failSummary = fails.map(([st, a]: [string, any]) => `【${st} FAIL】${(a?.reply ?? "").slice(-600)}`).join("\n\n");
  await runRole(id, "developer");
  const key = `${id}:developer`;
  const session = sessions.get(key);
  if (!session) throw new Error("developer 会话未建立");
  emit({ key: ekey(key), type: "model", source: "accepted", provider: session.agent.state.model.provider, model: session.agent.state.model.id, thinking: "" });
  const memReinject = await memoryReinjectPrefix(key); // G4：补注记忆（若会话刚恢复/刚压缩）
  void withAgentSlot(session.agent.state.model.provider, () => runPromptSafe(key, session, `${memReinject}上一轮审查/测试 FAIL，请修复后重新走 done。\n\n失败摘要：\n${failSummary}`), key);
  return { ok: true, attempts: attempts + 1, message: `已回修 ${attempts + 1}/2，developer 正在处理` };
}

// ---------- 自检（内嵌，跑 kernel 前先过）----------
export async function selfTest() {
  const backup = existsSync(STATE_FILE) ? readFileSync(STATE_FILE, "utf8") : null;
  try {
    pinWorktree("TEST-1", "/tmp/wt-x");
    { const s = loadState(); s.tickets["TEST-1"].stage = "picked"; saveState(s); }
    // bash 过滤
    const rev = ROLES.reviewer, dev = ROLES.developer;
    console.assert(!commandAllowed("git push origin main", dev), "deny push");
    console.assert(commandAllowed("mvn compile -pl x", rev), "allow mvn");
    console.assert(!commandAllowed("rm -rf /", { ...dev, bashAllowlist: undefined }), "deny rm");
    console.assert(commandAllowed("git push x", rev) === false, "reviewer push not in allowlist");
    // 人工闸门
    let threw = false;
    try { await advance("TEST-1", "confirmed"); } catch { threw = true; }
    console.assert(threw, "human gate requires confirm");
    upsert("TEST-1").stage === "picked" || (() => { throw new Error("stage not picked"); })();
    await advance("TEST-1", "confirmed", true);
    // 阶段门控（写角色越阶段）——runRole 会 throw
    threw = false;
    try { await runRole("TEST-1", "developer"); } catch { threw = true; }
    console.assert(threw, "developer gated to developing stage");
    console.assert(cronMatches("*/30 * * * *", new Date("2026-08-26T10:30:00")), "cron */30");
    console.assert(!cronMatches("0 9 * * *", new Date("2026-08-26T10:30:00")), "cron 9am mismatch");
    console.assert(cronMatches("0 9 * * 1-5", new Date("2026-08-26T09:00:00")), "range 1-5 supported (F2-1)");
    console.assert(!cronMatches("0 9 * * 1-5", new Date("2026-08-29T09:00:00")), "range 1-5 excludes Sat");
    console.log("✓ selftest: bash filter + gates + stage-guard + cron");
  } finally {
    backup !== null ? writeFileSync(STATE_FILE, backup) : (() => {})();
  }
}

export async function testMcp(connector: McpConnector): Promise<{ ok: boolean; message: string }> {
  const extPath = resolvePath(WF_ROOT, connector.path);
  if (!existsSync(extPath)) return { ok: false, message: "extension 文件不存在" };
  if (connector.env && !process.env[connector.env]) return { ok: false, message: `缺少环境变量 ${connector.env}` };
  if (!connector.testUrl) return { ok: true, message: "extension 文件可读" };
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (connector.env) headers.authorization = /^Bearer\s/i.test(process.env[connector.env]!) ? process.env[connector.env]! : `Bearer ${process.env[connector.env]}`;
  try {
    // F1-4：server 无响应时 10s 返回失败态而非永久挂起（此前 fetch 无 signal，挂死还占着 UI 测试按钮）
    const r = await fetch(connector.testUrl, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "team-pi-agent", version: "0.1.0" } } }), signal: AbortSignal.timeout(10_000) });
    return r.ok ? { ok: true, message: `连接成功 (HTTP ${r.status})` } : { ok: false, message: `HTTP ${r.status}` };
  } catch (e: any) {
    const msg = /timeout|timed out/i.test(String(e?.message ?? e?.name ?? "")) || e?.name === "TimeoutError" ? "连接超时（10s）——server 无响应" : e.message;
    return { ok: false, message: msg };
  }
}

export function reloadSessions(): number {
  const count = sessions.size;
  // ponytail: 必须走 disposeSession（先 abort 再 dispose）——裸 dispose 留僵尸生成器，SSE 照发、槽位不还
  for (const key of [...sessions.keys()]) disposeSession(key);
  return count;
}

// ---------- 供应商（读 pi auth.json + models-store.json；写回 auth.json）----------
// 不自建 provider 存储——pi 的 models-store.json 是模型目录（只读），auth.json 是密钥（读写）
// ponytail: core/provider-store 不碰 agent 状态——拆分前 refreshProviderModels 末尾原地 reloadSessions，包装保行为一致
export async function refreshProviderModelsAndReload(name: string): Promise<{ endpoint: string; models: string[] }> {
  // A3：按请求操作者刷新本人模型目录探测（key 各自的；legacy 走全局 auth.json）
  const r = await refreshProviderModels(name, { authPath: authPathFor(currentOperator()) });
  reloadSessions();
  return r;
}

// 阶段三·任务 4：云效写草稿来源盖印（yunxiaoDraftSrc/get/set）已随旧写窗口入口一并退出，
// 唯一写路径 = 批准清单执行器（core/yunxiao-exec.ts），进度经 pi:decision 事件暴露。
