// agent.ts — P0-c agent 核心：会话生命周期/看门狗/并发闸/消息队列/runRole/advance/云效回写（kernel 收敛为装配层）
// 纯移动自 kernel.ts；SSE 总线接 core/bus，workspace 单例接 core/workspace（getCurrentWorkspace）
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync, realpathSync, symlinkSync } from "node:fs";
import { join, resolve as pathResolve } from "node:path";
import { execFile } from "node:child_process";
import { WF_ROOT, STATE_FILE, ARTIFACT_DIR, ATTACH_DIR, AGENT_DIR, HIST_DIR, PI_SESSION_DIR, AUTH_FILE, MODELS_FILE, MODELS_CONFIG_FILE, PORT, projectConfigFile, workspaceConfigFile } from "./paths";
import { WORKFLOW, ROLES, NEXT, PREV, type Stage, type RoleCfg, resolveStage, type TicketKind } from "./workflow";
import { readHistFile, histFile, maxSeqInDir, curSeq, setActiveSeq, deleteActiveSeq, loadHist, writeHist, appendHist, normalizeHistory, type HistFile } from "./history";
import { loadState, saveState, upsert, pinWorktree, setTicketArtifact, type Ticket, type Artifact, type FileChange } from "./tickets";
import { ensureWorktree } from "./worktree";
import { cronMatches, loadSched, saveSched } from "./scheduler";
import { loadSkillsList } from "./skills";
import { getCurrentWorkspace } from "./workspace";
import { refreshProviderModels } from "./provider-store";
import { emit } from "./bus";
import { listMcp, resolvePath, type McpConnector } from "../mcp-config";
import { prefetchGlobalMcpTools } from "../../pi-workflows-bootstrap/extensions/global-mcp";
import { commandAllowed, createSafeBash, createSafeWrite, dbxCallBlocked, pickGlobalMcpServers } from "../security";
import { resolveVerdict, gateFailNote } from "../stage-verdict";
import { buildFixLoopPrompt, parseClassification } from "../risk-classification";
import { YUNXIAO_TEAM, isYunxiaoTicketId, resolveYunxiaoConfig, yunxiaoApiBase, yunxiaoWorkitemUrl } from "../yunxiao-team";
import { walAppend as walLogAppend, walRemove as walLogRemove, walClear as walLogClear, walList, walFileName } from "../wal-log";
import { levelsFor, splitModelRef, loadStore } from "../models";
import { syncCompactionOverrides } from "./compaction-overrides";
import { maybeCompactBeforeSend, recordCompactionEvent } from "./auto-compact";
export { maybeCompactBeforeSend }; // routes/agent.ts 经 AgentDeps 注入调用（ag.maybeCompactBeforeSend）
import { ProviderPool, parseConcurrency } from "../provider-pool";
import { memCfgOf, memSearch, memAdd, shouldRemember, type MemCfg } from "../memory";
import { isConvId, getConv } from "./conv-store";
// ---------- 角色会话（边界：工具白名单 × cwd × bash 子命令过滤）----------
export const sessions = new Map<string, AgentSession>();     // key: `${ticketId}:${role}`
export const lastReplyOf = new Map<string, string>();
export const lastErrorOf = new Map<string, string>();
export const lastUsageOf = new Map<string, { model?: string; inTok?: number; outTok?: number; ms?: number }>(); // v7-O3 单轮成本
// 计划卡会话态：message_end 合并（泛化 1 步完成卡不覆盖多步主计划）；agent_end 全勾。UI 只画一张卡
export interface PlanStepK { n: number; text: string; done?: boolean; doing?: boolean }
export const lastPlanOf = new Map<string, { title: string; steps: PlanStepK[] }>();
export function parsePlanText(text: string): { title: string; steps: PlanStepK[] } | null {
  const lines = String(text ?? "").split("\n").map((l) => l.trim()).filter((l) => /^\s*(?:\*\*)?\s*(?:PLAN[:：]|STEP \d+\b)/i.test(l));
  if (!lines.some((l) => /PLAN[:：]/i.test(l))) return null;
  const title = (lines.find((l) => /PLAN[:：]/i.test(l)) ?? "").replace(/^\s*(?:\*\*)?\s*PLAN[:：]\s*/i, "").replace(/\*\*/g, "").trim() || "执行计划";
  const steps = lines.filter((l) => /STEP \d+/i.test(l)).map((l) => {
    const bare = l.replace(/\*\*/g, "").trim();
    const m = /^STEP (\d+)\s*(done|doing)?\s*[\/／:：—-]*\s*(.*)$/i.exec(bare);
    return { n: Number(m?.[1] ?? 0), text: m?.[3] ?? bare, done: /done/i.test(m?.[2] ?? ""), doing: /doing/i.test(m?.[2] ?? "") };
  });
  return steps.length ? { title, steps } : null;
}
export function mergePlanK(prev: { title: string; steps: PlanStepK[] } | null, next: { title: string; steps: PlanStepK[] }): { title: string; steps: PlanStepK[] } {
  if (!prev) return { ...next, steps: seqAdvanceK(next.steps) };
  if (prev.title === next.title && prev.steps.length === next.steps.length) return { ...next, steps: seqAdvanceK(next.steps) };
  if (next.steps.length === 1 && prev.steps.length > 1) return { title: prev.title, steps: prev.steps.map((s) => ({ ...s, done: true, doing: false })) };
  if (prev.steps.length === 1 && next.steps.length > 1) return { ...next, steps: seqAdvanceK(next.steps) };
  return { ...next, steps: seqAdvanceK(next.steps) };
}
// 序贯：进入第 i 步 doing，前面未 done 的视为完成
export function seqAdvanceK<T extends PlanStepK[]>(steps: T): T {
  let doingIdx = -1;
  steps.forEach((s, i) => { if (s.doing && !s.done) doingIdx = i; });
  if (doingIdx <= 0) return steps;
  let changed = false;
  const out = steps.map((s, i) => {
    if (i < doingIdx && !s.done) { changed = true; return { ...s, done: true, doing: false }; }
    return s;
  });
  return (changed ? out : steps) as T;
}
const cleanKeyK = (s: string) =>
  s.replace(/（.*$/, "").replace(/\(.*$/, "").replace(/[^\p{L}\p{N}]+/gu, "");
// 已有卡时从 assistant 正文推进度（模型不再重发 PLAN 头也能走）：裸 STEP 行 + 步骤关键词 + 序贯
export function advancePlanK(prev: { title: string; steps: PlanStepK[] } | null, text: string): { title: string; steps: PlanStepK[] } | null {
  if (!prev?.steps?.length) return prev;
  const raw = String(text ?? "");
  if (!raw.trim()) return prev;
  const steps = prev.steps.map((s) => ({ ...s }));
  let changed = false;
  for (const line of raw.split("\n")) {
    const m = /^\s*(?:\*\*)?\s*STEP\s*(\d+)\s*(done|doing|完成|进行中)?/i.exec(line);
    if (!m) continue;
    const idx = steps.findIndex((s) => s.n === Number(m[1]));
    if (idx < 0) continue;
    const mark = (m[2] ?? "").toLowerCase();
    if (mark === "done" || mark === "完成") {
      if (!steps[idx].done) { steps[idx] = { ...steps[idx], done: true, doing: false }; changed = true; }
    } else if (mark === "doing" || mark === "进行中") {
      if (!steps[idx].doing) { steps[idx] = { ...steps[idx], doing: true, done: false }; changed = true; }
    }
  }
  if (!/STEP\s*\d+/i.test(raw) && !/PLAN[:：]/i.test(raw)) {
    let hit = -1;
    for (let i = 0; i < steps.length; i++) {
      const key = cleanKeyK(steps[i].text);
      if (key.length >= 4 && raw.includes(key)) hit = i;
    }
    if (hit >= 0 && !steps[hit].doing) {
      steps[hit] = { ...steps[hit], doing: true, done: false };
      changed = true;
    }
  }
  const doingIdx = steps.reduce((acc, s, i) => (s.doing && !s.done ? i : acc), -1);
  if (doingIdx > 0) {
    for (let i = 0; i < doingIdx; i++) {
      if (!steps[i].done) { steps[i] = { ...steps[i], done: true, doing: false }; changed = true; }
    }
  }
  return changed ? { ...prev, steps } : prev;
}
export const planToLines = (p: { title: string; steps: PlanStepK[] }) => [
  `PLAN: ${p.title}`,
  ...p.steps.map((s) => `STEP ${s.n}${s.done ? " done" : s.doing ? " doing" : ""} ${s.text}`.replace(/\s+/g, " ").trim()),
];

// ---------- 工具声明 vs 实际注册对齐（防呆） ----------
// 角色 role.tools 是声明（进 prompt + allowedToolNames 白名单），实际能不能用取决于 workspace.json mcp[] 是否启用对应扩展。
// 工作区没启用时 pi 不会注册那些工具，模型看到 prompt 许诺却调不到 → 只能 curl 撒 SPA。把两边对齐：prompt 只列实际可用的，缺的显式告知。
export function alignToolDecls(roleTools: (string | { name: string; ask?: boolean })[], actual: string[]): { available: string[]; missing: string[] } {
  const declared = [...new Set(roleTools.map((x) => (typeof x === "string" ? x : x.name)).map((x) => (x === "bash" ? "safe_bash" : x)))];
  const actualSet = new Set(actual);
  return { available: declared.filter((t) => actualSet.has(t)), missing: declared.filter((t) => !actualSet.has(t)) };
}
export function unavailableToolsNote(missing: string[]): string {
  return missing.length
    ? `\n\n注意：以下工具在本工作区不可用（对应扩展/MCP 未启用），调用会报错，不要尝试：${missing.join("、")}。相关需求改用替代方案并向用户说明限制。`
    : "";
}

// 全局会话（__global__ / 企微 / 独立会话）的角色提示词：专属角色用自己的 systemPrompt，通用角色保留兜底文案。
//   修复：原先 isGlobal 分支无条件用通用文案，专属角色（prodlogbot/riskbot 等）的提示词在企微/全局会话里从未生效。
export function isGenericGlobalRole(role: { general?: boolean; systemPrompt?: string }): boolean {
  return !role.general && !role.systemPrompt;
}

// 专属角色在全局会话里的补充说明（cwd / 可用工具 / 缺失工具 / 只读与数据库边界）
export function globalRoleBoundaryNote(role: { readOnly?: boolean; dbx?: unknown; tools?: unknown[] }, aligned: { available: string[]; missing: string[] }): string {
  const lines = [`cwd=当前项目目录（钉定，勿越界）。`];
  if (aligned.available.length) lines.push(`可用工具按角色边界：${aligned.available.join("、")}。`);
  if (aligned.missing.length) lines.push(unavailableToolsNote(aligned.missing).trim());
  if (role.readOnly) lines.push("本角色为只读角色，禁止修改任何文件（报告只能写到 docs/ 下）。");
  if (role.dbx) lines.push("数据库访问只允许测试库的 SELECT/EXPLAIN；涉及写操作或生产库的步骤写进报告交给人工执行。");
  return lines.join("\n");
}


// ---------- 子代理看门狗（借鉴 Wa-PiAgent：所有事件都算进展）----------
// 每会话记录最后进展时间与是否在工具执行中；setInterval 探活，无进展超档 → abort + error/done 终态帧
// 档位：工具执行中 20 分钟（mvn 全量编译等长命令）/ 非工具 2 分钟（LLM 流式卡死）
// 看门狗预算。默认：工具执行中 20 分钟 / 其余 2 分钟，每 30 秒巡检一次。
// 环境变量只为测试缩短时间线而存在（集成测试里跑不了一轮 2 分钟）；生产不设置。
const envMs = (name: string, dflt: number) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : dflt; };
const WATCH_TOOL_MS = envMs("TEAM_PI_WATCH_TOOL_MS", 20 * 60_000);
const WATCH_IDLE_MS = envMs("TEAM_PI_WATCH_IDLE_MS", 2 * 60_000);
const WATCH_TICK_MS = envMs("TEAM_PI_WATCH_TICK_MS", 30_000);
// 预算文案：按实际大小选单位（测试里预算可能是几百毫秒，此前写死「分钟」会显示成「0 分钟」）
const fmtBudget = (ms: number) => ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(ms % 1000 ? 1 : 0)} 秒` : `${Math.round(ms / 60_000)} 分钟`;
const watchMap = new Map<string, { last: number; inTool: boolean; timer: ReturnType<typeof setInterval>; accum: number }>();
function watchStart(key: string): void {
  watchStop(key);
  watchMap.set(key, { last: Date.now(), inTool: false, accum: 0, timer: setInterval(() => {
    const w = watchMap.get(key);
    if (!w) return;
    const budget = w.inTool ? WATCH_TOOL_MS : WATCH_IDLE_MS;
    if (Date.now() - w.last < budget) return;
    const sess = sessions.get(key);
    watchStop(key);
    const msg = `看门狗：${fmtBudget(budget)}无任何进展事件，判定僵死，已中断本会话`;
    lastErrorOf.set(key, msg);
    markAborted(key); // 中断收尾：收尾处理器不当作正常完成（不报 turn/不全勾计划卡）
    emit({ key, type: "error", message: msg });
    emit({ key, type: "done" });
    try { sess?.abort(); } catch {}
    try { sess?.dispose(); } catch {}
    sessions.delete(key);
  }, WATCH_TICK_MS) });
}
export function watchTouch(key: string, inTool?: boolean): void {
  const w = watchMap.get(key);
  if (!w) return;
  w.last = Date.now();
  if (inTool !== undefined) w.inTool = inTool;
}
export function watchStop(key: string): void {
  const w = watchMap.get(key);
  if (w) { clearInterval(w.timer); watchMap.delete(key); }
}
// v12: 看门狗每轮重武装——watchStart 只在新建会话时跑（runRole 内），复用会话第 2+ 轮无人看守：
// 模型流静默断掉（无 error/agent_end，prompt Promise 永不落定）→ 永无终态帧，UI 转圈、槽位看着正常但会话僵尸（12-03 HLKCRM-4381 第二轮实测）。
// 每轮获槽后调 watchArm：已有表则重置计时，没有则补 watchStart——静默断流 2min 无进展被 abort + error/done 终态帧兜底。
export function watchArm(key: string): void {
  const w = watchMap.get(key);
  if (w) { w.last = Date.now(); w.inTool = false; w.accum = 0; return; }
  watchStart(key);
}
// pi 1.8 破坏面适配：agent_settled 自带 {aborted}。但 agent_end 先于 agent_settled 到达且无 aborted 指示——
// 本地 abort 入口先标记（看门狗强杀/主动停止/工单重启），收尾处理器据标记+1.8 字段判定中断收尾
const abortedKeys = new Set<string>();
export function markAborted(key: string): void { abortedKeys.add(key); }

// agent 调 ask_user → SSE 推 ask 事件 → UI 右下角弹卡（选项/自定义输入）→ POST /ask 回答 → Promise 落定，agent 继续
type AskReq = { key: string; question: string; options?: string[]; resolve: (v: string) => void; timer: NodeJS.Timeout };
export const pendingAsks = new Map<string, AskReq>();
let askSeq = 0;
// 云效子项查询缓存（工单号 → {items, at}），5 分钟
export const yxChildCache = new Map<string, { at: number; items: { serial: string; subject: string; status: string; assignee: string; url: string }[] }>();
// ponytail: 状态名 → 云效状态 identifier（探索者空间 Task 类型实测映射；Req 类可能不同，失败静默）
// 状态名 -> 云效状态 identifier：团队事实，单一真相源在 yunxiao-team.ts
const YX_STATUS_MAP: Record<string, string> = YUNXIAO_TEAM.statusIds;
// ponytail: 直编云效状态 = 本地镜像 + REST 回写（PUT workitems/:id {status}，实测空 200 即成功）；不弹闸门（单字段状态流转低风险）
export async function syncYunxiaoStatus(id: string, statusName: string): Promise<{ ok: boolean; message: string }> {
  try {
    if (!isYunxiaoTicketId(id) || !statusName) return { ok: false, message: "" };
    const tok = process.env.YUNXIAO_ACCESS_TOKEN ?? "";
    if (!tok) return { ok: false, message: "未配置 YUNXIAO_ACCESS_TOKEN" };
    // 按工单所属工作区解析空间配置（不看进程级 env：那由最后建会话的工作区决定，多工作区会串）
    const yx = resolveYunxiaoConfig(loadState().tickets[id]?.project, getCurrentWorkspace, WF_ROOT);
    const org = yx.orgId;
    const H = { "x-yunxiao-token": tok, "content-type": "application/json" };
    const base = yunxiaoApiBase(org);
    const cond = (sn: string) => JSON.stringify({ conditionGroups: [[{ className: "string", fieldIdentifier: "serialNumber", format: "input", operator: "CONTAINS", toValue: null, value: [sn] }]] });
    let parentId = "";
    for (const cat of ["Req", "Task"]) {
      const r: any = await (await fetch(`${base}/workitems:search`, { method: "POST", headers: H, body: JSON.stringify({ spaceId: yx.spaceId, category: cat, conditions: cond(id) }) })).json();
      const found: any[] = Array.isArray(r) ? r : (r.workitems ?? r.items ?? []);
      parentId = found.find((x: any) => x.serialNumber === id)?.id ?? "";
      if (parentId) break;
    }
    if (!parentId) return { ok: false, message: "云效未找到该工单" };
    const sid = YX_STATUS_MAP[statusName] ?? statusName;
    const res = await fetch(`${base}/workitems/${parentId}`, { method: "PUT", headers: H, body: JSON.stringify({ status: sid }) });
    // 400 = 云效拒绝流转（同状态/非法迁移，云效状态机管辖）——明确报给 UI，不静默
    if (res.status === 400) {
      const detail = (await res.json().catch(() => ({})))?.errorMessage ?? "云效拒绝该状态流转";
      return { ok: false, message: detail };
    }
    if (!res.ok && res.status !== 200 && res.status !== 204) return { ok: false, message: `回写失败 HTTP ${res.status}` };
    yxChildCache.delete(id);
    // ponytail: 顺手把云效侧负责人回填本地（看板「负责人」列的数据源——首次下拉回写后就有值）
    try {
      const w: any = await (await fetch(`${base}/workitems/${parentId}`, { headers: H })).json().then((d) => d?.workitem ?? d);
      const name = w?.assignedTo?.name ?? "";
      if (name) { const st = loadState(); if (st.tickets[id]) { st.tickets[id]!.yxAssignee = name; saveState(st); } }
    } catch {}
    return { ok: true, message: "" };
  } catch (e: any) { return { ok: false, message: e.message }; }
}
// ponytail: 事件 key 带 #seq（路由用）；error/done 兜底帧在 /prompt 处构造时也需要
export const ekey = (key: string) => curSeq(key) > 1 ? `${key}#${curSeq(key)}` : key;
// ponytail: 云效写草稿来源会话——写工具（yunxiao_create_task 等）发起时盖印，/yunxiao/confirm 回传 src 给 UI 路由续跑（此前回 UI selected，弹窗确认回错对话）
let yunxiaoDraftSrc = "";
// ponytail: 频道会话（wecom:*）按通用口径走，不做每轮记忆检索——频道消息是日志查询非项目纠偏
export const isGlobalConv = (key: string) => key === "__global__" || key.startsWith("wecom:") || key.startsWith("sched:");
export const createAskUserTool = (sessionKey: string) => ({
  name: "ask_user",
  label: "询问用户",
  description: "需要用户拍板时调用（方案二选一、歧义澄清、确认执行）。把问题与候选项说清；一次只问一个问题。用户答案会作为工具结果返回；无人应答 90 秒则返回超时提示，此时停止等待，把问题写成文字让用户回复。",
  parameters: {
    type: "object" as const,
    properties: {
      question: { type: "string", description: "要问的问题（具体、可直接回答）" },
      options: { type: "array", items: { type: "string" }, description: "候选项（1-4 个，可省略=自由输入）" },
    },
    required: ["question"],
  },
  async execute(_id: string, params: { question: string; options?: string[] }) {
    const askId = `ask-${Date.now()}-${++askSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pendingAsks.delete(askId)) emit({ key: sessionKey, type: "ask", id: askId, event: "expired" });
        resolve({ content: [{ type: "text", text: "[无人应答，已超时] 不要继续假设——把这个问题作为普通文字发给用户，等下一轮用户回复。" }], details: {}, isError: false });
      }, 90_000);
      pendingAsks.set(askId, { key: sessionKey, question: params.question, options: params.options, resolve: (v: string) => resolve({ content: [{ type: "text", text: `用户回答：${v}` }], details: {}, isError: false }), timer });
      emit({ key: sessionKey, type: "ask", id: askId, event: "new", question: params.question, options: params.options ?? [] });
    });
  },
});


const yxPairLock = new Set<string>();
export async function autoPairRelated(serial: string): Promise<string[]> {
  if (yxPairLock.has(serial)) return [];
  yxPairLock.add(serial);
  try {
    const tok = process.env.YUNXIAO_ACCESS_TOKEN ?? "";
    if (!tok) return [];
    // serial 是云效编号：先按编号找到本地工单拿它的工作区；找不到则用当前工作区
    const proj = Object.values(loadState().tickets).find((t) => t.id === serial)?.project;
    const yx = resolveYunxiaoConfig(proj, getCurrentWorkspace, WF_ROOT);
    const org = yx.orgId;
    const space = yx.spaceId;
    const H = { "x-yunxiao-token": tok, "content-type": "application/json" };
    const base = yunxiaoApiBase(org);
    const cond = JSON.stringify({ conditionGroups: [[{ className: "string", fieldIdentifier: "serialNumber", format: "input", operator: "CONTAINS", toValue: null, value: [serial] }]] });
    const r: any = await (await fetch(`${base}/workitems:search`, { method: "POST", headers: H, body: JSON.stringify({ spaceId: space, category: "Req", conditions: cond }) })).json();
    const found: any[] = Array.isArray(r) ? r : (r.workitems ?? r.items ?? []);
    const selfId = found.find((x: any) => x.serialNumber === serial)?.id ?? "";
    if (!selfId) return [];
    const sibs: string[] = [];
    for (const rel of await (await fetch(`${base}/workitems/${selfId}/relationRecords?relationType=SUB`, { headers: H })).json() ?? []) {
      const w: any = await (await fetch(`${base}/workitems/${rel.resourceId}`, { headers: H })).json().then((d: any) => d?.workitem ?? d).catch(() => null);
      if (w?.serialNumber) sibs.push(w.serialNumber);
    }
    const s = loadState();
    const me = s.tickets[serial];
    if (!me) return [];
    const paired: string[] = [];
    for (const sib of sibs) {
      if (s.tickets[sib]) {
        paired.push(sib);
        const a = new Set(me.related ?? []); a.add(sib); me.related = [...a];
        const o = s.tickets[sib];
        const b = new Set(o.related ?? []); b.add(serial); o.related = [...b];
      }
    }
    if (paired.length) { me.updatedAt = new Date().toISOString(); saveState(s); }
    return paired;
  } catch { return []; }
  finally { yxPairLock.delete(serial); }
}

function resolveCwd(role: RoleCfg, t: Ticket): string {
  if (role.cwd === "$worktree") {
    if (!t.worktree) throw new Error(`工单 ${t.id} 未钉 worktree，写角色拒绝召唤（POST /pin 先钉）`);
    // 并行保护：写角色不允许钉在共享 repo 根（多工单互踩）——必须先 POST /worktree 建独立工作区
    if (!role.readOnly && pathResolve(t.worktree) === pathResolve(join(WF_ROOT, "projects", t.project ?? getCurrentWorkspace(), "repo"))) {
      throw new Error(`并行保护：工单 ${t.id} 的 worktree 是共享 repo 根。请先 POST /worktree {"id":"${t.id}"} 创建独立工作区`);
    }
    return t.worktree;
  }
  // ponytail: 自定义绝对路径（如 pi 角色钉 team-pi-agent 仓库）
  if (role.cwd && role.cwd.startsWith("/")) return role.cwd;
  // $repo = worktree 所在 repo 根；没钉的用当前项目 repo 兜底
  return t.worktree ? join(t.worktree, "..") : join(WF_ROOT, "projects", t.project ?? getCurrentWorkspace(), "repo");
}

// ---------- 全局并发闸 ----------
// ponytail: per-provider 池（默认 2，AGENT_MAX_CONCURRENT 统一设）；撞 429 把 env 调小即可，按模型再拆等真痛了再说
// 非法值（abc / 0 / 空串 / 负数）回退到默认并告警：原写法此时「有空位」恒为 false，内核照常启动但任务永远排队
const { max: MAX_CONCURRENT, warning: concurrencyWarning } = parseConcurrency(process.env.AGENT_MAX_CONCURRENT, 2);
if (concurrencyWarning) console.error(`[agent] ${concurrencyWarning}`);

// ---------- 会话内 pending 消息队列（Hermes 消息队列卡片的内核侧）----------
// busy 时插话入队，idle 后按序发出；UI 通过 /queue 查看/上移/删除
interface QueuedMsg { id: string; text: string; image?: string }
export const toImages = (image?: string) => image ? [{ type: "image" as const, data: image.replace(/^data:\w+\/\w+;base64,/, ""), mimeType: image.startsWith("data:image/png") ? "image/png" : "image/jpeg" }] : undefined;
// 粘贴图落盘桥接：data URI → attachments/<yyyymmdd>/<hhmmss>-<rand>.<ext>。
// 为什么：①角色提示词要求视觉分析走 zai_vision_call（入参是本地路径/URL，收不了 base64）②模型侧 image content 之外，
// 路径让工具通道也能拿到同一张图。返回 null = 落盘失败（不阻塞主通道，模型侧 image 仍发）。
export function saveAttachment(image?: string): string | null {
  if (!image) return null;
  try {
    const ext = image.startsWith("data:image/png") ? "png" : image.startsWith("data:image/gif") ? "gif" : image.startsWith("data:image/webp") ? "webp" : "jpg";
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const day = d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
    const name = pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + "-" + Math.random().toString(36).slice(2, 6) + "." + ext;
    const dir = join(ATTACH_DIR, day);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, name);
    writeFileSync(target, Buffer.from(image.replace(/^data:\w+\/\w+;base64,/, ""), "base64"));
    return target;
  } catch { return null; }
}

const queues = new Map<string, QueuedMsg[]>();
const draining = new Set<string>();
// ---------- 空闲会话回收（对齐 Wa IDLE_REAP_THRESHOLD_MS；我们 in-process 无保温窗，默认放宽到 10min，AGENT_IDLE_REAP_MS 可调）----------
export const lastActiveAt = new Map<string, number>();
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
  let n = 0;
  for (const key of [...sessions.keys()]) {
    if (!key.endsWith(`:${roleName}`)) continue;
    const s = sessions.get(key);
    if (opts?.skipStreaming && s?.agent.state.isStreaming) { dirtySessions.add(key); continue; }
    disposeSession(key); n++;
  }
  return n;
}
export function pendingQueue(key: string): QueuedMsg[] { if (!queues.has(key)) queues.set(key, []); return queues.get(key)!; }
// ---------- 队列三段语义（对齐 Wa 2026-11-18）：停止=中断当前轮且队列暂停不续跑；立即=steerImmediate 单入口；清空=唯一下队入口 ----------
const pausedDrains = new Set<string>();
export const pauseQueue = (key: string) => { pausedDrains.add(key); }; // POST /stop 调
export const resumeQueue = (key: string) => { pausedDrains.delete(key); }; // POST /queue/run 调
export const isQueuePaused = (key: string) => pausedDrains.has(key);
// ---------- pending WAL：排队消息落盘（对齐 Wa pending-messages，防 kernel 重启静默丢消息）----------
// 只覆盖「排队等待」窗口：交付（appendHist 进历史）即删——历史已有文本，不自动重发防双回复。
const PENDING_DIR = join(WF_ROOT, "pending");
// WAL 读写全部走 wal-log.ts（按会话串行 + 原子写）。此前 walAppend 用 append、walRemove 用独立的读改写，
// 两者交错时已确认的条目会复活、新入队的会丢（Wa 12-01 同根因事故，见 wal-log.test.ts 对照组）。
const pendingFileOf = (key: string) => join(PENDING_DIR, walFileName(key));
function walAppend(key: string, entry: QueuedMsg) { void walLogAppend(PENDING_DIR, key, { ...entry, key }); }
function walRemove(key: string, id: string) { void walLogRemove(PENDING_DIR, key, id); }

// 队列卡「移除」与 steer 摘除共用：内存 + WAL 同步删
export function removeQueued(key: string, id: string) {
  const q = pendingQueue(key);
  const i = q.findIndex((x) => x.id === id);
  if (i >= 0) q.splice(i, 1);
  walRemove(key, id);
}
// 「清空」=唯一下队入口：内存 + WAL 整文件清（对齐 Wa：同步清 pending WAL）
export function clearQueued(key: string) {
  queues.set(key, []);
  void walLogClear(PENDING_DIR, key);
}
// kernel 启动回灌：pending/*.jsonl → queues Map（Wa：进程重启后由 agent-manager 自动重投，同语义）
export function restorePendingFromWal() {
  if (!existsSync(PENDING_DIR)) return;
  let n = 0;
  try {
    for (const f of readdirSync(PENDING_DIR)) {
      if (!f.endsWith(".jsonl")) continue;
      for (const e of walList(PENDING_DIR, f.slice(0, -".jsonl".length))) {
        // 条目自带 key（文件名是清洗过的，不能反推）；没有 key 的坏条目跳过
        const k = typeof e.key === "string" ? e.key : "";
        if (!k || typeof e.id !== "string" || typeof e.text !== "string") continue;
        pendingQueue(k).push({ id: e.id, text: e.text, ...(e.image ? { image: e.image as string } : {}) } as QueuedMsg);
        n++;
      }
    }
  } catch { }
  if (n) console.log(`[wal] pending 队列已回灌 ${n} 条`);
}
export function drainQueue(key: string, session: AgentSession) {
  if (draining.has(key)) return;
  draining.add(key);
  (async () => {
    try { await session.waitForIdle(); } catch { draining.delete(key); return; }
    for (;;) {
      if (pausedDrains.has(key)) { draining.delete(key); return; } // 停止=暂停：剩余队列原地保留，等「立即」恢复
      if (!sessions.get(key)) { draining.delete(key); break; } // 会话被看门狗击杀/已重建：剩余消息留在队列+WAL，下次入队或重启回灌时重投（绝不灌进死会话静默丢弃）
      const next = pendingQueue(key).shift();
      if (!next) break;
      appendHist(key, "user", next.text, next.image);
      lastPlanOf.delete(key); // 排队消息下队 = 新回合，不复用上一张计划
      walRemove(key, next.id); // ack：已进历史，WAL 撤（不自动重发防双回复）
      lastActiveAt.set(key, Date.now());
      // 发送前 kernel 轨压缩检查（双轨压缩；引擎轨阈值已对齐，这里达标多半引擎也会压，先压降另一轨空转）
      await maybeCompactBeforeSend(key, session);
      try { await session.prompt(next.text, next.image ? { images: [{ type: "image" as const, data: next.image.replace(/^data:\w+\/\w+;base64,/, ""), mimeType: next.image.startsWith("data:image/png") ? "image/png" : "image/jpeg" }] } : undefined); await session.waitForIdle(); } catch { /* 单条失败继续 */ }
    }
    draining.delete(key);
  })();
}
// 入队唯一入口：内存 + WAL 同步（/prompt busy 插话用）
export function enqueueQueued(key: string, text: string, image?: string) {
  const entry: QueuedMsg = { id: `q${Date.now()}${Math.random().toString(36).slice(2, 6)}`, text, image };
  pendingQueue(key).push(entry);
  walAppend(key, entry);
  return entry.id;
}

// 并发闸的真身在 src/provider-pool.ts（独立模块，被单测直接覆盖）。这里只负责把事件接到 SSE 总线上。
const pool = new ProviderPool({
  maxConcurrent: MAX_CONCURRENT,
  onStart: (k) => emit({ key: ekey(k), type: "queue-start" }),
  onQueue: (k, position) => emit({ key: ekey(k), type: "queue", position }),
});
export const withAgentSlot = <T,>(provider: string, fn: () => Promise<T>, key = ""): Promise<T> => pool.acquire(provider, fn, key);
export const busyList = (): string[] => [...busyTickets, ...[...sessions].filter(([, s]) => s.agent.state.isStreaming).map(([key]) => key.split(":")[0])];
// v7-O4 全局并发仪表快照
export function agentsSnapshot() {
  return { ...pool.snapshot(), busy: [...busyTickets] };
}
// ponytail: dispose 不 abort 会留僵尸生成器（prompt 在飞、SSE 照发 → UI busy 永挂/双思考）；杀会话必先 abort
export function disposeSession(key: string) {
  const s = sessions.get(key);
  if (s?.agent.state.isStreaming) { markAborted(key); void s.abort().catch(() => {}); }
  s?.dispose(); sessions.delete(key); lastReplyOf.delete(key); lastErrorOf.delete(key); lastUsageOf.delete(key); dirtySessions.delete(key);
}
// ponytail: prompt+终态帧必发——wecom/scheduler 等非 WebUI 路径失败只写 lastErrorOf 不发 SSE，UI busy 永挂；统一走这里
export async function runPromptSafe(key: string, session: AgentSession, text: string, images?: unknown) {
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

export async function runRole(ticketId: string, roleName: string, opts?: { thinking?: string; model?: string }): Promise<{ reply: string; verdict?: "PASS" | "FAIL" }> {
  const role = ROLES[roleName];
  if (!role) throw new Error(`未知角色 ${roleName}（roles.json）`);
  // v11 独立会话（c- 前缀）：不进 state.json——极简工单形状，stage 门控/cwd 走 isGlobal 分支
  const t = isConvId(ticketId)
    ? { id: ticketId, stage: "picked" as Stage, project: getConv(ticketId)?.project, updatedAt: "" }
    : upsert(ticketId);

  // 阶段门控：写角色只在 workflow 绑定阶段可召唤；只读角色全阶段可用
  // ponytail: __global__（不关联工单的对话）无阶段语义 → 跳过阶段门控；cwd 固定当前项目目录
  const isGlobal = isConvId(ticketId) || ticketId === "__global__" || ticketId.startsWith("wecom:");
  // 门控按分流后的绑定关系判：risk 工单的 developing 绑的是 riskbot（risk 节覆盖），developer 只绑需求工单的 developing
  const kindOf = (t as { kind?: TicketKind }).kind;
  const stageBindsRole = (st: Stage) => resolveStage(kindOf, WORKFLOW[st]).role === roleName;
  const boundStage = (Object.keys(WORKFLOW) as Stage[]).find(stageBindsRole);
  if (!isGlobal && !role.readOnly && boundStage && t.stage !== boundStage) {
    throw new Error(`角色 ${roleName} 绑定阶段 ${boundStage}，当前 ${t.stage}，拒绝召唤（工单 ${t.id}）`);
  }

  const cwd = isGlobal
    ? ((): string => { if (role.cwd && role.cwd.startsWith("/")) return role.cwd; try { const p = JSON.parse(readFileSync(workspaceConfigFile(t.project ?? getCurrentWorkspace()), "utf8")).path; if (p && existsSync(p)) return p; } catch {} return join(WF_ROOT, "projects", t.project ?? getCurrentWorkspace(), "repo"); })()
    : resolveCwd(role, t);
  const key = `${ticketId}:${roleName}`;
  let session = sessions.get(key);
  // 角色默认模型也必须生效；UI model/thinking 只做会话级覆盖，不写回团队规范
  const store = loadStore(MODELS_FILE);
  // ponytail: model 支持逗号 fallback 链（"glm-5.2:high,glm-5.3-flash:high"）——主模型缺失/下线自动落到下一个（DeepSeek 402 教训）；单串行为不变
  const chain = String(opts?.model ?? role.model).split(",").map((x) => x.trim()).filter(Boolean);
  const desiredThinking = opts?.thinking ?? (chain[0].includes(":") ? chain[0].split(":")[1] : "high");
  const pickModel = (): { provider: string; id: string; from: string } => {
    const scanProv = (id: string) => Object.entries(store).find(([, v]: any) => (v.models ?? []).some((m: any) => m.id === id))?.[0];
    for (const entry of chain) {
      const [rawMid, th = desiredThinking] = entry.includes(":") ? entry.split(":") : [entry, desiredThinking];
      // 兼容 provider 前缀（UI/wecom 传 "zai/glm-5.3-flash"）：①完整串本身是模型 id（合法含 / 的 id）→ 原样；
      // ②前缀是已知 provider 且其下有此模型 → 按前缀选 provider、剥前缀；③裸 id 全局扫描；都不中试链下一段（不再默认 zai 拼成 zai/zai/...）
      let prov: string | undefined;
      let mid = rawMid;
      const slash = rawMid.indexOf("/");
      // 前缀是已知 provider → 永远按「provider/模型」语义解析（优先），防 models-store 里同名 id（如 vercel-ai-gateway 的 zai/glm-5.3-flash）抢配；
      // 前缀不是已知 provider 才把完整串当模型 id 原样扫描
      if (slash > 0 && scanProv(rawMid.slice(0, slash))) {
        const pre = rawMid.slice(0, slash);
        const bare = rawMid.slice(slash + 1);
        if ((store as any)[pre]?.models?.some((m: any) => m.id === bare)) { prov = pre; mid = bare; }
        else if (scanProv(bare)) { prov = scanProv(bare); mid = bare; }
      } else if (slash > 0) {
        const bare = rawMid.slice(slash + 1);
        if (scanProv(bare)) { prov = scanProv(bare); mid = bare; }
        else { prov = scanProv(rawMid); mid = rawMid; }
      } else {
        prov = scanProv(rawMid);
      }
      if (!prov || !levelsFor(store, prov, mid).includes(th)) continue;
      return { provider: prov, id: mid, from: entry };
    }
    throw new Error(`模型链全部不可用: ${chain.join(" → ")}（models-store.json）`);
  };
  const picked = pickModel();
  const [roleModelId0] = chain[0].split(":");
  const roleProvider = Object.entries(store).find(([, v]: any) => (v.models ?? []).some((m: any) => m.id === roleModelId0))?.[0] ?? "zai";
  const desiredRef = `${picked.provider}/${picked.id}`;
  const [mProvider = roleProvider, mId] = splitModelRef(desiredRef);
  const levels = levelsFor(store, mProvider, mId);
  if (!levels.includes(desiredThinking)) throw new Error(`模型 ${desiredRef} 不支持思考档位 ${desiredThinking}，可选: ${levels.join("/")}`);
  if (picked.from !== chain[0] && !opts?.model) emit({ key, type: "error", message: `角色默认模型 ${chain[0]} 不可用，已回退到 ${picked.from}` });

  if (session && dirtySessions.has(key)) {
    // 配置变更时正在流式被标脏的会话：现在要复用它了，先重建（旧会话还握着旧 systemPrompt/工具集）
    dirtySessions.delete(key);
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
    const enabledExtensions = listMcp(wFile).filter((x) => x.enabled).map((x) => resolvePath(WF_ROOT, x.path));
    // 云效写扩展：空间配置经环境注入（yunxiao-write.ts 读取；写令牌走闸门，见 /yunxiao/confirm）
    const wsCfg = (() => { try { return JSON.parse(readFileSync(wFile, "utf8")); } catch { return {}; } })();
    if (wsCfg.mcp?.some((x: McpConnector) => x.name === "yunxiao-write" && x.enabled) && wsCfg.yunxiao) {
      // 只给扩展用（yunxiao-write 在 jiti 的另一个模块实例里，只能经 env 拿配置）。
      // 内核自己不再读这个变量——内核侧按工单工作区解析，见 yunxiao-team.resolveYunxiaoConfig。
      // 已知限制：扩展侧仍是进程级，两个 yunxiao 配置不同的工作区【并发】时，扩展工具调用可能拿到对方空间。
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
    const allSkills = loadSkillsList(workspaceName).filter((x) => x.enabled);
    // ponytail: 角色 skills 白名单（缺省全量）——logbot 不该看到 yunxiao-defect-pull，技能也是上下文与边界
    const enabledSkills = (role.skills ? allSkills.filter((x) => role.skills!.includes(x.name)) : allSkills).map((x) => x.path);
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
      // ponytail: inline extension 唯一职责 = tool_call 拦截（pi SDK 原生 block 机制，不包工具）
      // ponytail: read 去重守卫——规范/文档/SKILL 同路径重复 read 直接 block 并告知已读过（实测全仓重复读 212 次，长会话注意力挤出后的机械重读烧 token+往返）
      // 升级路径：若误伤多，改白名单（只拦 docs/ 与 skills）或按 mtime 失效
      extensionFactories: [
        ...(askTools.size ? [{ name: "ask-gate", hidden: true, factory: (pi: any) => {
        pi.on("tool_call", async (event: any) => {
          if (!askTools.has(event.toolName)) return;
          const answer = await new Promise<string>((resolve) => {
            const askId = `askgate-${Date.now()}-${++askSeq}`;
            // C2: ask 卡带上下文——工具入参截断 200 字 + 到期时间戳（UI 显示参数与倒计时，超时不静默）
            const askDetail = (() => { try { return JSON.stringify((event as any).input ?? (event as any).args ?? {}); } catch { return "{}"; } })().slice(0, 200);
            const askExpiresAt = Date.now() + 90_000;
            const timer = setTimeout(() => { if (pendingAsks.delete(askId)) emit({ key, type: "ask", id: askId, event: "expired", expiresAt: askExpiresAt }); resolve("__timeout__"); }, 90_000);
            pendingAsks.set(askId, { key, question: `放行工具调用 ${event.toolName}？`, options: ["允许", "拒绝"], resolve: (v: string) => resolve(v), timer });
            emit({ key, type: "ask", id: askId, event: "new", question: `放行工具调用 ${event.toolName}？`, options: ["允许", "拒绝"], detail: askDetail, expiresAt: askExpiresAt });
          });
          if (answer === "允许") return;
          return { block: true, reason: answer === "__timeout__" ? "用户 90 秒未应答，工具被拒。停止该操作，把需要确认的内容写成文字问用户。" : "用户拒绝了本次工具调用。不要重试同一操作，改为文字向用户说明。" };
        });
      } }] : []),
        { name: "read-dedup", hidden: true, factory: (pi: any) => {
          const seenDocs = new Set<string>(); // 会话内已读过的规范/文档路径
          pi.on("tool_call", (event: any) => {
            if (event.toolName !== "read") return;
            const raw = String(event.input?.path ?? "");
            const norm = raw.replace(/^\.\//, "").replace(/\\/g, "/");
            if (!/(^|\/)(docs\/|skills\/|AGENTS\.md|CLAUDE\.md|README\.md|规范)/.test(norm) && !norm.endsWith("SKILL.md")) return;
            if (seenDocs.has(norm)) {
              return { block: true, reason: `本会话已读过 ${raw}（内容未变，全文就在上文）。直接引用已有内容继续，不要再 read；仅当怀疑文件已变更时才重读并说明变化点。` };
            }
            seenDocs.add(norm);
          });
        } },
        // ponytail: DBX 防线——仅 role.dbx 配置了的角色生效（riskbot 等出报告角色）。判定逻辑在 security.ts（纯函数+单测）。
        //   拦两类：写 SQL（含 WITH…DELETE / 注释伪装 / 多语句）与禁用连接（生产库；只传不透明 connection_id 也拒）
        ...(role.dbx ? [{ name: "dbx-guard", hidden: true, factory: (pi: any) => {
          const policy = role.dbx!;
          pi.on("tool_call", (event: any) => {
            const blocked = dbxCallBlocked(event.toolName, event.input ?? event.args ?? {}, policy);
            if (!blocked) return;
            return { block: true, reason: `ROLE_BOUNDARY: ${blocked}。本角色只能对测试库执行 SELECT/EXPLAIN——把需要写操作的步骤写进报告交给人工执行，不要换写法重试。` };
          });
        } }] : []),
      ],
    });
    await resourceLoader.reload();
    // ponytail: tools 兼容两形态——"bash" 字符串 | {name:"bash", ask:true}（调前弹 ask_user 卡）。activeTools 取名字
    const toolNames = (role.tools as any[]).map((x: any) => typeof x === "string" ? x : x.name);
    const constrainedBash = toolNames.includes("bash");
    // ponytail: write → safe_write 同构 bash→safe_bash——readOnly 角色的 write 交给 docs 守卫版（否则 builtin write 无守卫可写任意路径）
    const activeTools = toolNames.map((x) => x === "bash" ? "safe_bash" : x === "write" ? "safe_write" : x);
    const modelRuntime = await ModelRuntime.create({ authPath: AUTH_FILE, modelsPath: MODELS_CONFIG_FILE, modelsStorePath: MODELS_FILE, refreshOnCreate: false });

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
        createAskUserTool(key)],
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
        if (rec) emit({ key: ekeyLine, type: "compaction", event: "end", reason: rec.reason, tokensBefore: rec.tokensBefore, aborted: rec.aborted, at: rec.at });
        else emit({ key: ekeyLine, type: "compaction", event: "start", reason: (e as any).reason });
      }
      if (e?.type === "message_end" && e.message?.role === "assistant") {
        const c = e.message.content;
        const text = Array.isArray(c) ? c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n") : String(c ?? "");
        if (text) {
          lastReplyOf.set(key, text); appendHist(key, "assistant", text);
          // v7-O3：usage 采样（pi SDK 字段名不统一，全兼容）
          const u: any = (e.message as any)?.usage;
          if (u) {
            const prev = lastUsageOf.get(key) ?? {};
            lastUsageOf.set(key, {
              model: `${e.message.provider ?? ""}/${e.message.model ?? ""}`.replace(/^\//, "") || prev.model,
              inTok: Number(u.input ?? u.inputTokens ?? u.promptTokens ?? prev.inTok ?? 0) || 0,
              outTok: Number(u.output ?? u.outputTokens ?? u.completionTokens ?? prev.outTok ?? 0) || 0,
              ms: prev.ms ?? 0,
            });
          }
          // 计划卡：message_end 全量解析 → 与 lastPlanOf 合并 → emit 合并后的完整步骤（UI 只画一张卡）
          // 兼容 markdown 加粗；泛化 1 步完成卡不覆盖多步主计划
          const parsed = parsePlanText(text);
          if (parsed) {
            const merged = mergePlanK(lastPlanOf.get(key) ?? null, parsed);
            lastPlanOf.set(key, merged);
            emit({ key: ekeyLine, type: "plan", lines: planToLines(merged) });
          } else {
            // 模型常不重发 PLAN 块：正文提到某步（如「实施改动」）或裸 STEP n 也推进度
            const adv = advancePlanK(lastPlanOf.get(key) ?? null, text);
            if (adv) {
              lastPlanOf.set(key, adv);
              emit({ key: ekeyLine, type: "plan", lines: planToLines(adv) });
            }
          }
          // 项目记忆写入：最后一条 user 消息带明确记忆信号才落 mem0（门禁在代码）；fire-and-forget 不阻塞回合
          const mc = ((): MemCfg | null => { try { return memCfgOf(join(WF_ROOT, "memory.json"), workspaceConfigFile(t.project ?? getCurrentWorkspace())); } catch { return null; } })();
          if (mc) {
            const userMsgs = loadHist(key).filter((m) => m.who === "user");
            const lastUser = userMsgs[userMsgs.length - 1]?.text ?? "";
            if (lastUser && shouldRemember(lastUser)) memAdd(mc, lastUser, text, key.split(":")[0]).catch(() => {});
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
      else if (e?.type === "tool_execution_start") { emit({ key: ekeyLine, type: "tool", name: e.toolName, args: e.args }); if (/^yunxiao_(create|update)/.test(e.toolName)) yunxiaoDraftSrc = key; } // ponytail: 云效写工具发起时记来源会话，确认后续跑回对对话
      else if (e?.type === "message_update") {
        const ev = e.assistantMessageEvent;
        if (ev?.type === "thinking_delta" && ev.delta) emit({ key: ekeyLine, type: "thinking", text: String(ev.delta).slice(0, 300) });
        else if (ev?.type === "text_delta" && ev.delta) emit({ key: ekeyLine, type: "delta", text: String(ev.delta).slice(0, 200) });
      }
      else if (e?.type === "agent_end" || e?.type === "agent_settled") {
      // pi 1.8 破坏面适配：agent_settled 自带 {aborted}。中断收尾（/stop、看门狗强杀、disposeSession）
      // 不当作正常完成——不报 turn 工时、不全勾计划卡；watchStop + done 终态帧照发（UI 解挂优先，重复 done UI 已兼容）
      const aborted = e.type === "agent_settled" ? e.aborted === true : abortedKeys.has(key);
      const w = watchMap.get(key);
      if (!aborted && w) { w.accum += Date.now() - w.last; w.last = Date.now(); }
      const usage = lastUsageOf.get(key);
      if (usage) lastUsageOf.set(key, { ...usage, ms: w?.accum ?? 0 });
      if (!aborted) {
        emit({ key: ekeyLine, type: "turn", elapsedMs: w?.accum ?? 0 });
        // 本轮结束：计划卡全勾（子任务完成要能体现）——模型没逐步标 done 也兜底
        const lp = lastPlanOf.get(key);
        if (lp && !lp.steps.every((s) => s.done)) {
          const doneAll = { title: lp.title, steps: lp.steps.map((s) => ({ ...s, done: true, doing: false })) };
          lastPlanOf.set(key, doneAll);
          emit({ key: ekeyLine, type: "plan", lines: planToLines(doneAll) });
        }
      }
      // settled 是运行收尾的最后一个事件，本地标记使命完成（下一轮正常收尾不受影响）
      if (e.type === "agent_settled") abortedKeys.delete(key);
      watchStop(key); emit({ key: ekeyLine, type: "done" });
    }
    });
    // 角色边界写进首条消息（prompt 层；工具白名单是进程级，双层）。
    // 原生 SessionManager 已恢复上下文时不重复发系统提示
    if (!hadContext) {
      // 工具防呆：角色声明但本工作区没 provider（workspace.json mcp 未启用）→ prompt 只许诺实际可用的，缺的显式告知、日志可查
      const aligned = alignToolDecls(role.tools, session!.getActiveToolNames());
      if (aligned.missing.length) console.log(`[tools] ${key}（${roleName}）声明但本工作区未提供: ${aligned.missing.join("、")}——检查 workspace.json 的 mcp 配置`);
      // 项目记忆：冷启动检索一次注入（每会话一次）；mem0 不可达静默跳过
      const mc = ((): MemCfg | null => { try { return memCfgOf(join(WF_ROOT, "memory.json"), workspaceConfigFile(t.project ?? getCurrentWorkspace())); } catch { return null; } })();
      let memBlock = "";
      if (mc) {
        // ponytail: 全局对话用通用 query（避免召回工单调试记忆导致开场接旧话茬）；工单保持原 query
        const q = ticketId === "__global__" ? "长期约定 偏好 项目配置" : `${roleName} ${role.displayName} 项目约定 纠偏 工作流`;
        const mhits = await memSearch(mc, q, ticketId === "__global__" ? 4 : 6).catch(() => []);
        if (mhits.length) memBlock = `<memory-context>\n${mhits.map((h) => `- ${h.memory}`).join("\n")}\n</memory-context>\n\n`;
      }
      // 功能知识索引：knowledge/_index.md 指向 repo 文档，agent 按条 read（渐进披露）
      const kIdx = join(WF_ROOT, "projects", t.project ?? getCurrentWorkspace(), "knowledge", "_index.md");
      const kBlock = existsSync(kIdx) ? `<knowledge-index>\n${readFileSync(kIdx, "utf8")}\n</knowledge-index>\n\n` : "";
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
  const cfg = WORKFLOW[stage];
  const t = upsert(id);
  // 风险项工单（kind=risk）按阶段覆盖角色与指令；需求工单走主配置（含 workflow.json 里已存在的 prompt）
  const eff = resolveStage((t as { kind?: TicketKind }).kind, cfg);
  if (!eff.role) throw new Error(`阶段 ${stage} 无绑定角色`);
  const effPrompt = eff.prompt?.trim();
  // 前序产物全文内联（每份截 6k）——给路径不如给内容，read 还得猜路径
  const prior = Object.entries(t.artifacts ?? {}).flatMap(([st, a]) => {
    if (!a) return [];
    let body = "";
    try { body = readFileSync(a.ref, "utf8").slice(0, 6000); } catch {}
    return [`# 前序产物：${st}${a.verdict ? `（verdict=${a.verdict}）` : ""}\n${body || a.reply || "（内容不可读，见 " + a.ref + "）"}`];
  });
  const ctx = [
    `工单 ${id}（类型：${(t as { kind?: TicketKind }).kind === "risk" ? "风险项排查" : "需求"}），阶段 ${stage}。`,
    t.worktree ? `worktree: ${t.worktree}` : "",
    ...prior,
    prior.length ? "" : "（无前序产物——本工单跳过了分析，直接按工单号与代码现状推进）",
    effPrompt ? `\n## 本阶段执行指令\n${effPrompt}` : "",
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
  await withAgentSlot(session.agent.state.model.provider, () => session.prompt(`${ctx}\n\n执行本阶段职责，产出写入回复。`, { streamingBehavior: "followUp" }).catch((e: any) => { promptError = e?.message ?? String(e); }));
  try { await session.waitForIdle(); } catch (e: any) { promptError ||= e?.message ?? String(e); }
  const reply = lastReplyOf.get(key) ?? "";
  const isGate = cfg.gate === "review-pass" || cfg.gate === "test-pass";
  // 闸门阶段（done / testing）拿不到有效结论一律 FAIL——判定逻辑在 stage-verdict.ts（纯函数 + 单测）
  const resolved = resolveVerdict({ reply, error: lastErrorOf.get(key) ?? promptError }, isGate);
  let verdict = resolved.verdict;
  const failReason = verdict === "FAIL" ? resolved.reason : undefined;
  // v4 §2 机器闸：reviewer 声称 PASS 但测试证据缺失/失败 → 强制 FAIL（生产与验收分离，不信口供信证据）
  let gateNote = "";
  if (verdict === "PASS" && stage === "done" && (t as { kind: TicketKind }).kind !== "risk") {
    const testsOk = /Tests run: \d+[^\n]*Failures: 0, Errors: 0/.test(reply);
    const compiled = /BUILD SUCCESS/.test(reply);
    if (!testsOk || !compiled) {
      verdict = "FAIL";
      gateNote = "\n\n---\n[机器闸] VERDICT 声称 PASS 但缺少有效测试/编译证据（需含 BUILD SUCCESS 与 Tests run: N, Failures: 0, Errors: 0）——自动判 FAIL，请补全验证证据。";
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
      for (const line of porcelain.trim().split("\n")) {
        if (!line) continue;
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

  return finishArtifact(id, stage, key, { reply, verdict, gateNote, changes, changesTruncated });
}

/** 把阶段产物落盘并登记进 state：正文 + 可选的 verdict + 机器闸说明 + 结构化改动清单 */
async function finishArtifact(id: string, stage: Stage, key: string, o: { reply: string; verdict?: "PASS" | "FAIL"; gateNote?: string; changes?: FileChange[]; changesTruncated?: boolean }): Promise<Artifact> {
  const full = o.reply + (o.gateNote ?? "");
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
  return artifact;
}

// ---------- advance：唯一状态变更入口（门控+钩子）----------
// 防重入：工单级互斥——同工单并发 advance（双击/两人同时推）会双跑 execStage，第二次直接 409 语义拒绝
export const busyTickets = new Set<string>();
// 已注入过产物摘要的会话（进程内一次性）
export const sessionPromptedInjected = new Set<string>();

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
export async function advance(id: string, to: Stage, confirm = false): Promise<Ticket & { artifact?: Artifact }> {
  if (busyTickets.has(id)) throw new Error(`工单 ${id} 阶段执行中，勿重复推进`);
  busyTickets.add(id);
  try {
  const s = loadState();
  const t = s.tickets[id] ?? upsert(id);
  const backward = PREV[t.stage]?.includes(to);
  if (!NEXT[t.stage]?.includes(to) && !backward) throw new Error(`非法流转: ${t.stage} → ${to}（工单 ${id}）`);
  const cfg = WORKFLOW[to];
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
    return tk;
  }
  if (cfg?.gate === "human" && !confirm) throw new Error(`阶段 ${to} 是人工闸门，需 confirm:true`);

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
    }
  }

  // 风险项工单：诊断完成（developing）后预建 worktree（hotfix 分支）——done 闸门确认 CODE 后可直接开工，不用回 picked 补环境
  const kindRisk = (loadState().tickets[id] as { kind?: TicketKind } | undefined)?.kind === "risk";
  if (kindRisk && to === "done") { try { ensureWorktree(id); } catch (e) { console.error(`[advance] risk 工单 ${id} 预建 worktree 失败（不阻断）:`, (e as Error).message); } }
  // 分流后的阶段配置：risk 工单的诊断/复查/核验是机器阶段（risk 节即视为 auto），需求工单维持 workflow.json 的 auto 语义
  const effTo = resolveStage((loadState().tickets[id] as { kind?: TicketKind }).kind, cfg);
  if (effTo.auto && effTo.role) {
    const artifact = await execStage(id, to);
    if ((cfg.gate === "review-pass" || cfg.gate === "test-pass") && artifact.verdict === "FAIL") {
      return { ...t, artifact }; // 判 FAIL 不前移（stage 保持原阶段）：调用方看 verdict 自行回退/修复后重推
    }
  }
  // 修 read-modify-write 覆盖坑（5019 实测）：execStage 内部已 loadState/saveState 登记产物，
  //   这里若用 execStage 前的旧快照整包 saveState，会把刚登记的 artifacts 覆盖回旧值（UI/定性闸门读不到报告）。
  //   落 stage 前必须重新 loadState，只改 stage/updatedAt 两个键。
  const st2 = loadState();
  st2.tickets[id]!.stage = to; st2.tickets[id]!.updatedAt = new Date().toISOString(); saveState(st2);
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
      memAdd(mc, `完成工单 ${id}`, digest || `工单 ${id} 已部署`, st2.tickets[id]!.project ?? getCurrentWorkspace()).catch(() => {});
    }
  }
  if (to === "deployed") saveState(st2);
  // F2：进入 developing 时 worktree 是共享 repo 根 → 自动建独立 worktree（并行保护前置，不弹回用户）
  if (to === "developing") {
    const s4 = loadState();
    const tk = s4.tickets[id]!;
    const sharedRepo = join(WF_ROOT, "projects", tk.project ?? getCurrentWorkspace(), "repo");
    if (tk.worktree && pathResolve(tk.worktree) === pathResolve(sharedRepo)) {
      // 自调用固定走 127.0.0.1：内核默认只绑回环，不依赖 localhost 的解析结果（也不受 TEAM_PI_BIND 影响）
      try { await fetch(`http://127.0.0.1:${PORT}/worktree`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) }); } catch {}
    }
  }
  const s5 = loadState();
  return { ...s5.tickets[id]!, ...(cfg?.auto ? { artifact: s5.tickets[id]!.artifacts?.[to] } : {}) };
  } finally { busyTickets.delete(id); }
}

// v7-F8：同 sprint 全部 deployed → 写一次性复盘任务并立即跑（state.retros 防重）
function firstCompletedSprint(s: { tickets: Record<string, Ticket> }): string | null {
  const map: Record<string, { total: number; done: number }> = {};
  for (const t of Object.values(s.tickets)) {
    if (!t.sprint || t.archived || t.id.startsWith("sched:") || t.id === "__global__" || t.id.startsWith("wecom:")) continue;
    const e = map[t.sprint] ??= { total: 0, done: 0 };
    e.total++;
    if (t.stage === "deployed") e.done++;
  }
  for (const [sp, e] of Object.entries(map)) if (e.total > 0 && e.done === e.total) return sp;
  return null;
}
export function maybeRetro(s: { tickets: Record<string, Ticket>; retros?: Record<string, string> }): string | null {
  const sp = firstCompletedSprint(s);
  if (!sp) return null;
  s.retros ??= {};
  if (s.retros[sp]) return null;
  // 先建任务、再标记完成。顺序反过来的话：任务建成后被删/没建成，「已复盘」标记却已经落下，
  // 复盘永远不会再来一次（生产 state.json 里 SPRINT-V62 / v38 就是这个形态：标记了，任务没了）。
  try {
    const tasks = loadSched();
    const name = `retro:${sp}`;
    tasks[name] = {
      name,
      cron: "* * * * *", // once 任务不看 cron；留合法值避免旧解析器报错
      role: "analyst",
      prompt: `迭代 ${sp} 已全部 deployed。请基于看板工单产物做一次迭代复盘：做了什么、卡在哪、下一迭代建议。不写代码，不推进工单。`,
      enabled: true,
      once: true, // 一次性：下一轮巡检即跑，跑完自动停。此前写 "0 0 1 1 *" 实际只在每年 1 月 1 日命中
    };
    saveSched(tasks);
    s.retros[sp] = new Date().toISOString();
    saveState(s as any);
    console.log(`[retro] 迭代 ${sp} 已全部 deployed，复盘任务 ${name} 已登记（once）`);
  } catch (e) { console.error(`[retro] 登记复盘任务失败（不标记完成，下次重试）:`, (e as Error).message); }
  return sp;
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
    if (PREV[t.stage]?.includes("developing")) await advance(id, "developing", true);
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
  void withAgentSlot(session.agent.state.model.provider, () => runPromptSafe(key, session, `上一轮审查/测试 FAIL，请修复后重新走 done。\n\n失败摘要：\n${failSummary}`), key);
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
    console.assert(!cronMatches("0 9 * * 1-5", new Date("2026-08-26T09:00:00")), "range not supported → false");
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
    const r = await fetch(connector.testUrl, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "team-pi-agent", version: "0.1.0" } } }) });
    return r.ok ? { ok: true, message: `连接成功 (HTTP ${r.status})` } : { ok: false, message: `HTTP ${r.status}` };
  } catch (e: any) { return { ok: false, message: e.message }; }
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
  const r = await refreshProviderModels(name);
  reloadSessions();
  return r;
}

// ponytail: 云效写草稿来源会话——写工具（yunxiao_create_task 等）发起时盖印，/yunxiao/confirm 回传 src 给 UI 路由续跑
export const getYunxiaoDraftSrc = () => yunxiaoDraftSrc;
export const setYunxiaoDraftSrc = (v: string) => { yunxiaoDraftSrc = v; };
