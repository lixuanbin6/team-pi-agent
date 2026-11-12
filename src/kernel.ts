// kernel.ts — 团队 pi-agent：工单状态机 × 角色门控 × 会话钉 worktree
// 设计文档: docs/DESIGN.md。分层：kernel(本文件) ← pi-workflows(workflow/roles.json, MR 评审) ← pi SDK(引擎)
// HTTP+SSE 起步；无 GUI/无 DAG/无鉴权(本机)。
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, renameSync, realpathSync, symlinkSync } from "node:fs";
import { join, resolve as pathResolve } from "node:path";
import { homedir } from "node:os";
import { listMcp, toggleMcp, resolvePath, type McpConnector } from "./mcp-config";
import { contentType, uiFile } from "./static-ui";
import { commandAllowed, createSafeBash, createSafeWrite } from "./security";
import { levelsFor, splitModelRef, loadStore } from "./models";
import { modelEndpoints, parseModelList, toStoredModels, normalizeContext, type ProviderApi } from "./provider-models";
import { memCfgOf, memSearch, memList, memAdd, memDelete, readMemoryGlobal, writeMemoryGlobal, readMemoryProject, writeMemoryProject, shouldRemember, type MemCfg } from "./memory";

// ---------- P0-a 接线：域模块唯一真相源收敛到 src/core，只读路由拆 src/routes ----------
import { WF_ROOT, STATE_FILE, ARTIFACT_DIR, PORT, UI_ROOT, AGENT_DIR, HIST_DIR, PI_SESSION_DIR, WS_CURRENT_FILE, MEMORY_GLOBAL_FILE, AUTH_FILE, MODELS_FILE, MODELS_CONFIG_FILE, projectConfigFile, workspaceConfigFile } from "./core/paths";
import { WORKFLOW, ROLES, NEXT, PREV, type Stage, type RoleCfg } from "./core/workflow";
import { readHistFile, histFile, maxSeqInDir, curSeq, setActiveSeq, deleteActiveSeq, loadHist, writeHist, appendHist, normalizeHistory, type HistFile } from "./core/history";
import { loadState, saveState, upsert, isGlobalTicket, pinWorktree, setTicketArtifact, type Ticket, type Artifact } from "./core/tickets";
import { loadSched, saveSched, cronMatches, type SchedTask } from "./core/scheduler";
import { listProviders, saveProviderKey, writeCustomProviderConfig, discoverProviderModels, refreshProviderModels, type ProviderInfo } from "./core/provider-store";
import { loadSkillsList, readWorkspaceSkills, writeWorkspaceSkills } from "./core/skills";
import { listWorkspaces, initialWorkspace } from "./core/workspace";
import { metaRoutes } from "./routes/meta";
import { historyRoutes } from "./routes/history";
import { ticketsRoutes } from "./routes/tickets";
import { adminRoutes } from "./routes/admin";
import { yunxiaoRoutes } from "./routes/yunxiao";

// 兼容面保持：kernel-exports.test / 桌面壳仍从 kernel 取这些名字
export { normalizeHistory, isGlobalTicket, pinWorktree, listProviders };

const memCfgFor = (wFile: string): MemCfg | null => memCfgOf(MEMORY_GLOBAL_FILE, wFile);
const memCfgCurrent = (): MemCfg | null => memCfgOf(MEMORY_GLOBAL_FILE, workspaceFile());
// 工单属性直改（sprint 等元数据；不碰 stage——状态机唯一入口是 advance）
export function setTicketMeta(id: string, patch: { sprint?: string; alias?: string; archived?: boolean; planStart?: string; planEnd?: string; yxStatus?: string }): Ticket {
  if (!id || id === "undefined") throw new Error(`无效工单 id（收到 ${JSON.stringify(id)}）`);
  const s = loadState();
  const t = s.tickets[id] ?? { id, stage: "picked" as Stage, updatedAt: "" };
  if (patch.sprint !== undefined) t.sprint = patch.sprint || undefined;
  if (patch.alias !== undefined) t.alias = patch.alias || undefined;
  // ponytail: 计划起止/云效状态镜像——本地直编字段，UI 行内可改
  if (patch.planStart !== undefined) t.planStart = patch.planStart || undefined;
  if (patch.planEnd !== undefined) t.planEnd = patch.planEnd || undefined;
  if (patch.yxStatus !== undefined) t.yxStatus = patch.yxStatus || undefined;
  // ponytail: 归档=看板摘除+worktree 释放（分支/远端保留——上线的活儿随时可能要翻）
  if (patch.archived !== undefined && !t.archived && patch.archived && t.worktree) {
    try {
      const repoDir = join(WF_ROOT, "projects", t.project ?? currentWorkspace, "repo");
      const { execFileSync } = require("node:child_process");
      execFileSync("git", ["worktree", "remove", t.worktree, "--force"], { cwd: repoDir, encoding: "utf8" });
      const branch = execFileSync("git", ["branch", "--show-current"], { cwd: t.worktree, encoding: "utf8" }).trim();
      if (branch) { try { execFileSync("git", ["branch", "-D", branch], { cwd: repoDir }); } catch {} }
      t.worktree = undefined;
      sessions.get(`${id}:developer`)?.dispose(); sessions.delete(`${id}:developer`);
    } catch {} // ponytail: worktree 已被手动删过等场景——归档照常，不因清理失败卡死
  }
  if (patch.archived !== undefined) t.archived = patch.archived || undefined;
  t.updatedAt = new Date().toISOString();
  s.tickets[id] = t; saveState(s);
  return t;
}

// ---------- 角色会话（边界：工具白名单 × cwd × bash 子命令过滤）----------
const sessions = new Map<string, AgentSession>();     // key: `${ticketId}:${role}`
const lastReplyOf = new Map<string, string>();
const lastErrorOf = new Map<string, string>();

// ---------- SSE 事件总线（对齐 Hermes：工具调用/阶段推进实时可见）----------
// 内存广播，无历史回放——刷新页面丢旧事件可接受，UI 有 /state 兜底
type Listener = (data: string) => void;
const listeners = new Set<Listener>();
const emit = (event: object) => {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const l of listeners) l(frame);
};

// ---------- 子代理看门狗（借鉴 Wa-PiAgent：所有事件都算进展）----------
// 每会话记录最后进展时间与是否在工具执行中；setInterval 探活，无进展超档 → abort + error/done 终态帧
// 档位：工具执行中 20 分钟（mvn 全量编译等长命令）/ 非工具 2 分钟（LLM 流式卡死）
const WATCH_TOOL_MS = 20 * 60_000;
const WATCH_IDLE_MS = 2 * 60_000;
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
    const msg = `看门狗：${Math.round(budget / 60_000)} 分钟无任何进展事件，判定僵死，已中断本会话`;
    lastErrorOf.set(key, msg);
    emit({ key, type: "error", message: msg });
    emit({ key, type: "done" });
    try { sess?.abort(); } catch {}
    try { sess?.dispose(); } catch {}
    sessions.delete(key);
  }, 30_000) });
}
function watchTouch(key: string, inTool?: boolean): void {
  const w = watchMap.get(key);
  if (!w) return;
  w.last = Date.now();
  if (inTool !== undefined) w.inTool = inTool;
}
function watchStop(key: string): void {
  const w = watchMap.get(key);
  if (w) { clearInterval(w.timer); watchMap.delete(key); }
}

// agent 调 ask_user → SSE 推 ask 事件 → UI 右下角弹卡（选项/自定义输入）→ POST /ask 回答 → Promise 落定，agent 继续
type AskReq = { key: string; question: string; options?: string[]; resolve: (v: string) => void; timer: NodeJS.Timeout };
const pendingAsks = new Map<string, AskReq>();
let askSeq = 0;
// 云效子项查询缓存（工单号 → {items, at}），5 分钟
const yxChildCache = new Map<string, { at: number; items: { serial: string; subject: string; status: string; assignee: string; url: string }[] }>();
// ponytail: 状态名 → 云效状态 identifier（探索者空间 Task 类型实测映射；Req 类可能不同，失败静默）
const YX_STATUS_MAP: Record<string, string> = { "未开始": "f98acc0cbd850d327325903227", "进行中": "100010", "已完成": "100014", "已阻塞": "100012" };
// ponytail: 直编云效状态 = 本地镜像 + REST 回写（PUT workitems/:id {status}，实测空 200 即成功）；不弹闸门（单字段状态流转低风险）
async function syncYunxiaoStatus(id: string, statusName: string): Promise<{ ok: boolean; message: string }> {
  try {
    if (!/^HLKCRM-\d+$/.test(id) || !statusName) return { ok: false, message: "" };
    const tok = process.env.YUNXIAO_ACCESS_TOKEN ?? "";
    if (!tok) return { ok: false, message: "未配置 YUNXIAO_ACCESS_TOKEN" };
    const cfg = (() => { try { return JSON.parse(process.env.YUNXIAO_SPACE_CONFIG ?? "{}"); } catch { return {}; } })();
    const org: string = cfg.orgId ?? "68b533edefefeec54ed622b6";
    const H = { "x-yunxiao-token": tok, "content-type": "application/json" };
    const base = `https://openapi-rdc.aliyuncs.com/oapi/v1/projex/organizations/${org}`;
    const cond = (sn: string) => JSON.stringify({ conditionGroups: [[{ className: "string", fieldIdentifier: "serialNumber", format: "input", operator: "CONTAINS", toValue: null, value: [sn] }]] });
    let parentId = "";
    for (const cat of ["Req", "Task"]) {
      const r: any = await (await fetch(`${base}/workitems:search`, { method: "POST", headers: H, body: JSON.stringify({ spaceId: cfg.spaceId ?? "f9464a01e909d4da2a63b54e5d", category: cat, conditions: cond(id) }) })).json();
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
const ekey = (key: string) => curSeq(key) > 1 ? `${key}#${curSeq(key)}` : key;
// ponytail: 云效写草稿来源会话——写工具（yunxiao_create_task 等）发起时盖印，/yunxiao/confirm 回传 src 给 UI 路由续跑（此前回 UI selected，弹窗确认回错对话）
let yunxiaoDraftSrc = "";
// ponytail: 频道会话（wecom:*）按通用口径走，不做每轮记忆检索——频道消息是日志查询非项目纠偏
const isGlobalConv = (key: string) => key === "__global__" || key.startsWith("wecom:") || key.startsWith("sched:");
const createAskUserTool = (sessionKey: string) => ({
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
async function autoPairRelated(serial: string): Promise<string[]> {
  if (yxPairLock.has(serial)) return [];
  yxPairLock.add(serial);
  try {
    const tok = process.env.YUNXIAO_ACCESS_TOKEN ?? "";
    if (!tok) return [];
    const cfg = (() => { try { return JSON.parse(process.env.YUNXIAO_SPACE_CONFIG ?? "{}"); } catch { return {}; } })();
    const org: string = cfg.orgId ?? "68b533edefefeec54ed622b6";
    const space: string = cfg.spaceId ?? "f9464a01e909d4da2a63b54e5d";
    const H = { "x-yunxiao-token": tok, "content-type": "application/json" };
    const base = `https://openapi-rdc.aliyuncs.com/oapi/v1/projex/organizations/${org}`;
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
    if (!role.readOnly && pathResolve(t.worktree) === pathResolve(join(WF_ROOT, "projects", t.project ?? currentWorkspace, "repo"))) {
      throw new Error(`并行保护：工单 ${t.id} 的 worktree 是共享 repo 根。请先 POST /worktree {"id":"${t.id}"} 创建独立工作区`);
    }
    return t.worktree;
  }
  // ponytail: 自定义绝对路径（如 pi 角色钉 team-pi-agent 仓库）
  if (role.cwd && role.cwd.startsWith("/")) return role.cwd;
  // $repo = worktree 所在 repo 根；没钉的用当前项目 repo 兜底
  return t.worktree ? join(t.worktree, "..") : join(WF_ROOT, "projects", t.project ?? currentWorkspace, "repo");
}

// ---------- 全局并发闸 ----------
// ponytail: per-provider 池（默认 2，AGENT_MAX_CONCURRENT 统一设）；撞 429 把 env 调小即可，按模型再拆等真痛了再说
const MAX_CONCURRENT = Number(process.env.AGENT_MAX_CONCURRENT ?? 2);

// ---------- 会话内 pending 消息队列（Hermes 消息队列卡片的内核侧）----------
// busy 时插话入队，idle 后按序发出；UI 通过 /queue 查看/上移/删除
interface QueuedMsg { id: string; text: string; image?: string }
const toImages = (image?: string) => image ? [{ type: "image" as const, data: image.replace(/^data:\w+\/\w+;base64,/, ""), mimeType: image.startsWith("data:image/png") ? "image/png" : "image/jpeg" }] : undefined;
const queues = new Map<string, QueuedMsg[]>();
const draining = new Set<string>();
function pendingQueue(key: string): QueuedMsg[] { if (!queues.has(key)) queues.set(key, []); return queues.get(key)!; }
function drainQueue(key: string, session: AgentSession) {
  if (draining.has(key)) return;
  draining.add(key);
  (async () => {
    try { await session.waitForIdle(); } catch { draining.delete(key); return; }
    for (;;) {
      const next = pendingQueue(key).shift();
      if (!next) break;
      appendHist(key, "user", next.text, next.image);
      try { await session.prompt(next.text, next.image ? { images: [{ type: "image" as const, data: next.image.replace(/^data:\w+\/\w+;base64,/, ""), mimeType: next.image.startsWith("data:image/png") ? "image/png" : "image/jpeg" }] } : undefined); await session.waitForIdle(); } catch { /* 单条失败继续 */ }
    }
    draining.delete(key);
  })();
}

const providerInFlight = new Map<string, number>();
const agentWaiters: { provider: string; key: string; run: () => void }[] = [];
const withAgentSlot = <T,>(provider: string, fn: () => Promise<T>, key = ""): Promise<T> => new Promise((res) => {
  const run = () => { providerInFlight.set(provider, (providerInFlight.get(provider) ?? 0) + 1); if (key) emit({ key: ekey(key), type: "queue-start" }); fn().then(res, res).finally(() => {
    providerInFlight.set(provider, providerInFlight.get(provider)! - 1);
    const next = agentWaiters.findIndex((w) => (providerInFlight.get(w.provider) ?? 0) < MAX_CONCURRENT);
    if (next >= 0) agentWaiters.splice(next, 1)[0].run();
  }); };
  if ((providerInFlight.get(provider) ?? 0) < MAX_CONCURRENT) run();
  else { agentWaiters.push({ provider, key, run }); if (key) emit({ key: ekey(key), type: "queue", position: agentWaiters.length }); }
});
const busyList = (): string[] => [...busyTickets, ...[...sessions].filter(([, s]) => s.agent.state.isStreaming).map(([key]) => key.split(":")[0])];
// ponytail: dispose 不 abort 会留僵尸生成器（prompt 在飞、SSE 照发 → UI busy 永挂/双思考）；杀会话必先 abort
function disposeSession(key: string) {
  const s = sessions.get(key);
  if (s?.agent.state.isStreaming) void s.abort().catch(() => {});
  s?.dispose(); sessions.delete(key); lastReplyOf.delete(key); lastErrorOf.delete(key);
}
// ponytail: prompt+终态帧必发——wecom/scheduler 等非 WebUI 路径失败只写 lastErrorOf 不发 SSE，UI busy 永挂；统一走这里
async function runPromptSafe(key: string, session: AgentSession, text: string, images?: unknown) {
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

async function runRole(ticketId: string, roleName: string, opts?: { thinking?: string; model?: string }): Promise<{ reply: string; verdict?: "PASS" | "FAIL" }> {
  const role = ROLES[roleName];
  if (!role) throw new Error(`未知角色 ${roleName}（roles.json）`);
  const t = upsert(ticketId);

  // 阶段门控：写角色只在 workflow 绑定阶段可召唤；只读角色全阶段可用
  // ponytail: __global__（不关联工单的对话）无阶段语义 → 跳过阶段门控；cwd 固定当前项目目录
  const isGlobal = ticketId === "__global__" || ticketId.startsWith("wecom:");
  const boundStage = (Object.keys(WORKFLOW) as Stage[]).find((st) => WORKFLOW[st].role === roleName);
  if (!isGlobal && !role.readOnly && boundStage && t.stage !== boundStage) {
    throw new Error(`角色 ${roleName} 绑定阶段 ${boundStage}，当前 ${t.stage}，拒绝召唤（工单 ${t.id}）`);
  }

  const cwd = isGlobal
    ? ((): string => { if (role.cwd && role.cwd.startsWith("/")) return role.cwd; try { const p = JSON.parse(readFileSync(workspaceConfigFile(currentWorkspace), "utf8")).path; if (p && existsSync(p)) return p; } catch {} return join(WF_ROOT, "projects", currentWorkspace, "repo"); })()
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
      if (slash > 0 && !scanProv(rawMid)) {
        const pre = rawMid.slice(0, slash);
        const bare = rawMid.slice(slash + 1);
        if (scanProv(pre) && (store as any)[pre]?.models?.some((m: any) => m.id === bare)) { prov = pre; mid = bare; }
        else if (scanProv(bare)) { prov = scanProv(bare); mid = bare; }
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

  if (session && !session.agent.state.isStreaming) {
    const m = session.modelRuntime.getModel(mProvider, mId);
    if (!m) throw new Error(`模型 ${desiredRef} 不存在（models-store.json）`);
    if (session.agent.state.model.id !== m.id || session.agent.state.model.provider !== m.provider) await session.setModel(m);
    session.setThinkingLevel(desiredThinking as any);
    emit({ key, type: "model", source: "selected", provider: m.provider, model: m.id, thinking: desiredThinking });
  }
  if (!session) {
    const workspaceName = t.project ?? currentWorkspace;
    const wFile = workspaceConfigFile(workspaceName);
    const enabledExtensions = listMcp(wFile).filter((x) => x.enabled).map((x) => resolvePath(WF_ROOT, x.path));
    // 云效写扩展：空间配置经环境注入（yunxiao-write.ts 读取；写令牌走闸门，见 /yunxiao/confirm）
    const wsCfg = (() => { try { return JSON.parse(readFileSync(wFile, "utf8")); } catch { return {}; } })();
    if (wsCfg.mcp?.some((x: McpConnector) => x.name === "yunxiao-write" && x.enabled) && wsCfg.yunxiao) {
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
    const allSkills = loadSkillsList(workspaceName).filter((x) => x.enabled);
    // ponytail: 角色 skills 白名单（缺省全量）——logbot 不该看到 yunxiao-defect-pull，技能也是上下文与边界
    const enabledSkills = (role.skills ? allSkills.filter((x) => role.skills!.includes(x.name)) : allSkills).map((x) => x.path);
    // ponytail: 工具级 ask 闸门（借鉴 Managed Agents permission_policy: always_ask）——tools 里 {name, ask:true} 的工具调用前弹 ask_user 卡
    const askTools = new Set(role.tools.filter((x: any) => typeof x === "object" && x.ask).map((x: any) => x.name));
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
      ],
    });
    await resourceLoader.reload();
    // ponytail: tools 兼容两形态——"bash" 字符串 | {name:"bash", ask:true}（调前弹 ask_user 卡）。activeTools 取名字
    const toolNames = (role.tools as any[]).map((x: any) => typeof x === "string" ? x : x.name);
    const constrainedBash = toolNames.includes("bash");
    const activeTools = toolNames.map((x) => x === "bash" ? "safe_bash" : x);
    const modelRuntime = await ModelRuntime.create({ authPath: AUTH_FILE, modelsPath: MODELS_CONFIG_FILE, modelsStorePath: MODELS_FILE, refreshOnCreate: false });

    // pi 原生 SessionManager 是上下文真源；瘦 JSON 只保留列表预览/标题
    const hFile = histFile(key, curSeq(key));
    let hf: HistFile = { msgs: [] };
    try { hf = readHistFile(hFile); } catch {}
    let sessionManager: SessionManager | undefined;
    if (hf.sessionFile && existsSync(hf.sessionFile)) {
      try { sessionManager = SessionManager.open(hf.sessionFile, PI_SESSION_DIR, cwd); } catch {}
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
      watchTouch(key, !!(e?.type === "tool_execution_start") || undefined);
      if (e?.type === "message_end" && e.message?.role === "assistant") {
        const c = e.message.content;
        const text = Array.isArray(c) ? c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n") : String(c ?? "");
        if (text) {
          lastReplyOf.set(key, text); appendHist(key, "assistant", text);
          // 计划卡：assistant 回复里解析 PLAN:/STEP n done 行 → SSE 推 UI 渲染 PlanCard（生命周期=本回合）
          const planLines = text.split("\n").filter((l) => /^\s*(PLAN:|STEP \d+\b)/i.test(l));
          if (planLines.length) emit({ key: ekeyLine, type: "plan", lines: planLines.map((l) => l.trim()) });
          // 项目记忆写入：最后一条 user 消息带明确记忆信号才落 mem0（门禁在代码）；fire-and-forget 不阻塞回合
          const mc = ((): MemCfg | null => { try { return memCfgOf(join(WF_ROOT, "memory.json"), workspaceConfigFile(t.project ?? currentWorkspace)); } catch { return null; } })();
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
      const w = watchMap.get(key);
      if (w) { w.accum += Date.now() - w.last; w.last = Date.now(); }
      emit({ key: ekeyLine, type: "turn", elapsedMs: w?.accum ?? 0 });
      watchStop(key); emit({ key: ekeyLine, type: "done" });
    }
    });
    // 角色边界写进首条消息（prompt 层；工具白名单是进程级，双层）。
    // 原生 SessionManager 已恢复上下文时不重复发系统提示
    if (!hadContext) {
      // 项目记忆：冷启动检索一次注入（每会话一次）；mem0 不可达静默跳过
      const mc = ((): MemCfg | null => { try { return memCfgOf(join(WF_ROOT, "memory.json"), workspaceConfigFile(t.project ?? currentWorkspace)); } catch { return null; } })();
      let memBlock = "";
      if (mc) {
        // ponytail: 全局对话用通用 query（避免召回工单调试记忆导致开场接旧话茬）；工单保持原 query
        const q = ticketId === "__global__" ? "长期约定 偏好 项目配置" : `${roleName} ${role.displayName} 项目约定 纠偏 工作流`;
        const mhits = await memSearch(mc, q, ticketId === "__global__" ? 4 : 6).catch(() => []);
        if (mhits.length) memBlock = `<memory-context>\n${mhits.map((h) => `- ${h.memory}`).join("\n")}\n</memory-context>\n\n`;
      }
      // 功能知识索引：knowledge/_index.md 指向 repo 文档，agent 按条 read（渐进披露）
      const kIdx = join(WF_ROOT, "projects", t.project ?? currentWorkspace, "knowledge", "_index.md");
      const kBlock = existsSync(kIdx) ? `<knowledge-index>\n${readFileSync(kIdx, "utf8")}\n</knowledge-index>\n\n` : "";
      await withAgentSlot(mProvider, () => session!.prompt(isGlobal
        ? `${memBlock}${kBlock}你是团队智能体助手（全局对话，不关联工单）。帮助用户处理任意问题：答疑、写脚本、分析日志、查资料。需要改代码时先问清仓库路径再动手，遵循目标仓库的规范。${role.tools.length ? `可用工具按角色边界：${role.tools.join("、")}。` : ""}`
        : `${memBlock}${kBlock}${role.systemPrompt}\n\ncwd=${cwd}（钉定，勿越界）。\nbash 约束：${JSON.stringify(role.bashAllowlist ?? role.bashDenylist ?? "无")}。每次 bash 前自检是否命中约束，不命中就换 read 工具。`));
    }
  }
  return { reply: lastReplyOf.get(key) ?? "" };
}

// 阶段执行：产物落盘 + verdict 解析
async function execStage(id: string, stage: Stage): Promise<Artifact> {
  const cfg = WORKFLOW[stage];
  if (!cfg.role) throw new Error(`阶段 ${stage} 无绑定角色`);
  const t = upsert(id);
  // 前序产物全文内联（每份截 6k）——给路径不如给内容，read 还得猜路径
  const prior = Object.entries(t.artifacts ?? {}).flatMap(([st, a]) => {
    if (!a) return [];
    let body = "";
    try { body = readFileSync(a.ref, "utf8").slice(0, 6000); } catch {}
    return [`# 前序产物：${st}${a.verdict ? `（verdict=${a.verdict}）` : ""}\n${body || a.reply || "（内容不可读，见 " + a.ref + "）"}`];
  });
  const ctx = [
    `工单 ${id}，阶段 ${stage}。`,
    t.worktree ? `worktree: ${t.worktree}` : "",
    ...prior,
    prior.length ? "" : "（无前序产物——本工单跳过了分析，直接按工单号与代码现状推进）",
  ].filter(Boolean).join("\n\n");
  // 阶段 prompt 直接用 role.systemPrompt + 上下文；正式 prompt 模板进 pi-workflows/prompts/ 后从这里读
  const key = `${id}:${cfg.role}`;
  const { session } = await (async () => {
    await runRole(id, cfg.role!); // 复用会话建立逻辑
    return { session: sessions.get(key)! };
  })();
  // 上一次阶段任务可能仍在流（HTTP 断开不中断内核侧 agent）——排队等它跑完再发，不再抛 already processing
  if (session.agent.state.isStreaming) await session.waitForIdle();
  await withAgentSlot(session.agent.state.model.provider, () => session.prompt(`${ctx}\n\n执行本阶段职责，产出写入回复。`, { streamingBehavior: "followUp" }));
  await session.waitForIdle();
  const reply = lastReplyOf.get(key) ?? "";
  const verdict0 = /VERDICT:\s*(PASS|FAIL)/.exec(reply)?.[1] as "PASS" | "FAIL" | undefined;
  // v4 §2 机器闸：reviewer 声称 PASS 但测试证据缺失/失败 → 强制 FAIL（生产与验收分离，不信口供信证据）
  let verdict = verdict0;
  if (stage === "done" && verdict0 === "PASS") {
    const testsOk = /Tests run: \d+[^\n]*Failures: 0, Errors: 0/.test(reply);
    const compiled = /BUILD SUCCESS/.test(reply);
    if (!testsOk || !compiled) {
      verdict = "FAIL";
      lastReplyOf.set(key, reply + "\n\n---\n[机器闸] VERDICT 声称 PASS 但缺少有效测试/编译证据（需含 BUILD SUCCESS 与 Tests run: N, Failures: 0, Errors: 0）——自动判 FAIL，请补全验证证据。");
    }
  }

  mkdirSync(join(ARTIFACT_DIR, id), { recursive: true });
  const ref = join(ARTIFACT_DIR, id, `${stage}.md`);
  writeFileSync(ref, reply);
  // N5: worktree 改动文件清单追加（developer 改了什么一目了然）
  let changes = "";
  if (t.worktree && existsSync(t.worktree)) {
    try {
      const { execSync } = await import("node:child_process");
      changes = execSync(`git status --short && git diff --stat | tail -1`, { cwd: t.worktree, encoding: "utf8", timeout: 10_000 }).trim();
    } catch {}
  }
  const artifact: Artifact = { at: new Date().toISOString(), ref, reply: reply.slice(0, 2000) + (changes ? `\n\n📁 改动文件：\n${changes.slice(0, 1500)}` : "") };
  if (verdict) artifact.verdict = verdict;

  const s = loadState();
  s.tickets[id]!.artifacts = { ...(s.tickets[id]!.artifacts ?? {}), [stage]: artifact };
  saveState(s);
  return artifact;
}

// ---------- advance：唯一状态变更入口（门控+钩子）----------
// 防重入：工单级互斥——同工单并发 advance（双击/两人同时推）会双跑 execStage，第二次直接 409 语义拒绝
const busyTickets = new Set<string>();
// 已注入过产物摘要的会话（进程内一次性）
const sessionPromptedInjected = new Set<string>();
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
    st.tickets[id]!.stage = to; st.tickets[id]!.updatedAt = new Date().toISOString(); saveState(st);
    return st.tickets[id]!;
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

  if (cfg?.auto && cfg.role) {
    const artifact = await execStage(id, to);
    if ((cfg.gate === "review-pass" || cfg.gate === "test-pass") && artifact.verdict === "FAIL") {
      return { ...t, artifact }; // 判 FAIL 不前移（stage 保持原阶段）：调用方看 verdict 自行回退/修复后重推
    }
  }
  const st = loadState();
  st.tickets[id]!.stage = to; st.tickets[id]!.updatedAt = new Date().toISOString(); saveState(st);
  // N6: 企微通知（WECOM_WEBHOOK 存在时推送阶段完成消息）
  if (process.env.WECOM_WEBHOOK) {
    const hook = process.env.WECOM_WEBHOOK;
    const v = st.tickets[id]!.artifacts?.[to]?.verdict;
    fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ msgtype: "text", text: { content: `[pi-agent] ${id} → ${to}${v ? ` (${v})` : ""}` } }) }).catch(() => {});
  }
  // F2：进入 developing 时 worktree 是共享 repo 根 → 自动建独立 worktree（并行保护前置，不弹回用户）
  if (to === "developing") {
    const tk = st.tickets[id]!;
    const sharedRepo = join(WF_ROOT, "projects", tk.project ?? currentWorkspace, "repo");
    if (tk.worktree && pathResolve(tk.worktree) === pathResolve(sharedRepo)) {
      try { await fetch(`http://localhost:${PORT}/worktree`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) }); } catch {}
    }
  }
  return { ...st.tickets[id]!, ...(cfg?.auto ? { artifact: st.tickets[id]!.artifacts?.[to] } : {}) };
  } finally { busyTickets.delete(id); }
}

// ---------- 自检（内嵌，跑 kernel 前先过）----------
if (import.meta.main && process.argv.includes("--selftest")) {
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
  process.exit(0);
}

async function testMcp(connector: McpConnector): Promise<{ ok: boolean; message: string }> {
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

function reloadSessions(): number {
  const count = sessions.size;
  // ponytail: 必须走 disposeSession（先 abort 再 dispose）——裸 dispose 留僵尸生成器，SSE 照发、槽位不还
  for (const key of [...sessions.keys()]) disposeSession(key);
  return count;
}

// ---------- 供应商（读 pi auth.json + models-store.json；写回 auth.json）----------
// 不自建 provider 存储——pi 的 models-store.json 是模型目录（只读），auth.json 是密钥（读写）
// ponytail: core/provider-store 不碰 agent 状态——拆分前 refreshProviderModels 末尾原地 reloadSessions，包装保行为一致
async function refreshProviderModelsAndReload(name: string): Promise<{ endpoint: string; models: string[] }> {
  const r = await refreshProviderModels(name);
  reloadSessions();
  return r;
}

let currentWorkspace = "";
const workspaceFile = () => workspaceConfigFile(currentWorkspace);

const taskRunning = new Set<string>();
async function runTask(name: string): Promise<SchedTask & { skipped?: boolean }> {
  if (taskRunning.has(name)) return { ...loadSched()[name], skipped: true };
  taskRunning.add(name);
  try {
  const tasks = loadSched();
  const task = tasks[name];
  if (!task) throw new Error(`未知任务 ${name}`);
  // 定时任务走 ops/explorer 等只读角色，无工单 → 门控跳过（runRole 的门控只拦写角色）
  const fakeTicket = `sched:${name}`;
  pinWorktree(fakeTicket, join(WF_ROOT, "projects", currentWorkspace, "repo"));
  await runRole(fakeTicket, task.role);
  const key = `${fakeTicket}:${task.role}`;
  const session = sessions.get(key)!;
  if (session.agent.state.isStreaming) await session.waitForIdle(); // 复用会话时上轮可能仍在流
  await withAgentSlot(session.agent.state.model.provider, () => runPromptSafe(key, session, task.prompt), key);
  const reply = lastReplyOf.get(key) ?? "";
  task.lastRun = { at: new Date().toISOString(), reply: reply.slice(0, 2000), ok: reply.length > 0 };
  task.history = [{ at: task.lastRun.at, ok: task.lastRun.ok, reply: reply.slice(0, 800) }, ...(task.history ?? [])].slice(0, 10);
  tasks[name] = task; saveSched(tasks);
  // 企微通知——有 webhook 才发，失败不阻塞
  const hook = process.env.WECOM_WEBHOOK;
  if (hook) fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ msgtype: "text", text: { content: `【${name}】\n${reply.slice(0, 800)}` } }) }).catch(() => {});
  return task;
  } finally { taskRunning.delete(name); }
}

let schedTimer: ReturnType<typeof setInterval> | null = null;
function startScheduler() {
  if (schedTimer) return;
  schedTimer = setInterval(() => {
    const now = new Date();
    for (const [name, t] of Object.entries(loadSched())) {
      if (t.enabled && cronMatches(t.cron, now)) runTask(name).catch((e) => console.error(`[sched:${name}]`, e.message));
    }
  }, 60_000);
}

// ---------- HTTP ----------
const routes: Record<string, (req: Request) => Promise<Response> | Response> = {
    // P0-a：只读路由两域（meta 17 + history 7）拆至 src/routes/，deps 注入 kernel 状态；快照 scripts/snapshot-routes.ts --check 兜底
    ...metaRoutes({
      currentWorkspace: () => currentWorkspace,
      workspaceFile,
      memCfgCurrent,
      getYunxiaoDraftSrc: () => yunxiaoDraftSrc,
    }),
    ...historyRoutes({
      sessions,
      busyList,
      pendingQueue,
      currentWorkspace: () => currentWorkspace,
    }),
    ...ticketsRoutes({
      sessions, busyTickets, lastReplyOf, lastErrorOf,
      pendingQueue, watchStop, disposeSession, advance, runRole,
      autoPairRelated, emit, setTicketMeta,
      currentWorkspace: () => currentWorkspace,
      workspaceFile,
    }),
    ...adminRoutes({
      currentWorkspace: () => currentWorkspace,
      setCurrentWorkspace: (name: string) => { currentWorkspace = name; },
      workspaceFile,
      reloadSessions, testMcp, refreshProviderModelsAndReload, runTask, memCfgCurrent,
    }),
    ...yunxiaoRoutes({
      emit,
      yxChildCache,
      syncYunxiaoStatus,
    }),
    "GET /events": () => {
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          const send: Listener = (frame) => { try { controller.enqueue(enc.encode(frame)); } catch { listeners.delete(send); } };
          listeners.add(send);
          // 定期注释帧防代理超时 + 作为存活信号
          const keepAlive = setInterval(() => { try { controller.enqueue(enc.encode(": ka\n\n")); } catch { clearInterval(keepAlive); listeners.delete(send); } }, 15000);
          (send as any)._ka = keepAlive;
        },
        cancel() { /* 单连接场景：断开由 enqueue throw 兜底清理 */ },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    },
    "POST /wecom-channels/save": async (req) => {
      const { channels } = await req.json();
      if (!Array.isArray(channels)) return Response.json({ error: "channels 数组必填" }, { status: 400 });
      for (const c of channels) if (!c.name || !c.botId || !c.secret || !c.role) return Response.json({ error: "每条频道需 name/botId/secret/role" }, { status: 400 });
      const f = workspaceConfigFile(currentWorkspace);
      const ws = (() => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return {}; } })();
      ws.wecomChannels = channels.map((c: any) => ({ name: String(c.name), botId: String(c.botId), secret: String(c.secret), role: String(c.role), enabled: c.enabled !== false }));
      writeFileSync(f, JSON.stringify(ws, null, 2) + "\n");
      const { connectAll } = await import("./channel-wecom");
      const connected = connectAll(WF_ROOT, f, async (cfg, _chatId, text, reply) => {
        try {
          const isLog = text.startsWith("日志");
          const roleName = isLog ? "logbot" : cfg.role;
          const query = isLog ? text.slice(2).trim() : text;
          if (!query) { await reply("用法：日志 <报错关键字 | traceId>"); return; }
          await runRole("__global__", roleName);
          const session = sessions.get(`__global__:${roleName}`)!;
          await reply(`[${cfg.name}] 已收到，正在处理：${text.slice(0, 100)}`);
          await withAgentSlot(session.agent.state.model.provider, () =>
            session.prompt(query).catch((e: any) => { lastErrorOf.set(`__global__:${roleName}`, e.message ?? "prompt failed"); })
          , `__global__:${roleName}`);
          await reply((lastReplyOf.get(`__global__:${roleName}`) ?? "（无回复）").slice(0, 4000));
        } catch (e: any) { await reply(`[${cfg.name}] 处理失败：${e.message}`); }
      });
      return Response.json({ ok: true, connected });
    },
    "POST /ask": async (req) => {
      const { id, answer } = await req.json().catch(() => ({ id: "", answer: "" }));
      const ask = pendingAsks.get(String(id));
      if (!ask) return Response.json({ ok: false, error: "问题不存在或已超时" }, { status: 404 });
      pendingAsks.delete(String(id));
      clearTimeout(ask.timer);
      emit({ key: ask.key, type: "ask", id: String(id), event: "answered" });
      // ponytail: 答复=确认创建 且有云效草稿 → 代签发写窗口，再回给 agent 确认结果（无需用户再点确认条）
      if (String(answer ?? "").includes("确认创建") && process.env.YUNXIAO_WRITE_DRAFT) {
        delete process.env.YUNXIAO_WRITE_DRAFT;
        process.env.YUNXIAO_TOKEN_UNTIL = String(Date.now() + 10 * 60_000);
        emit({ type: "yunxiao-draft", pending: false });
        ask.resolve("用户已确认创建（写窗口已放行 10 分钟），请继续执行云效创建，完成后回报工单号。");
        return Response.json({ ok: true });
      }
      ask.resolve(String(answer ?? "").trim() || "（用户未填写，按你建议的默认方案继续）");
      return Response.json({ ok: true });
    },
    "POST /prompt": async (req): Promise<Response> => {
      // {id, message} 默认角色=当前阶段绑定；{id, role, message} 显式召唤（受门控）
      try {
        const { id, message, role, thinking, model, image, steer, msgId } = await req.json();
        const t = upsert(id);
        const roleName = role ?? WORKFLOW[t.stage]?.role;
        if (!roleName) return Response.json({ error: `阶段 ${t.stage} 无绑定角色，显式传 role` }, { status: 400 });
        // 超长输入前置校验：避免 GLM 400（内容超上下文）转成难懂的 502
        if (message.length > 200_000) return Response.json({ error: `消息过长（${message.length} 字符）。请精简后分批发送，或存为文件让 agent 用 read 读取。` }, { status: 400 });
        await runRole(id, roleName, (thinking || model) ? { thinking, model } : undefined); // 建立/复用会话 + 门控校验
        const key = `${id}:${roleName}`;
        const session = sessions.get(key)!;
        emit({ key: ekey(key), type: "model", source: "accepted", provider: session.agent.state.model.provider, model: session.agent.state.model.id, thinking: "" }); // ponytail: 立即回 busy 帧——memSearch/排队期间 UI 打点不再空窗
        // 对话页直招 developer/reviewer 时，首条消息前注入前序产物摘要——对话和阶段执行拿同样的上下文
        const priorArts = Object.entries(t.artifacts ?? {}).filter(([, a]) => Boolean(a));
        // ponytail: 身份/产物注入不再独立成轮（旧实现 await 完整 LLM 回合 → 首条消息 /prompt 阻塞 30s+）——拼进首条用户消息头部，0 额外往返
        let injectPrefix = "";
        if (!session.agent.state.isStreaming && !sessionPromptedInjected.has(`${key}#${curSeq(key)}`) && !loadHist(key, curSeq(key)).some((m) => m.who === "system" && m.text.includes("已注入"))) {
          sessionPromptedInjected.add(`${key}#${curSeq(key)}`);
          // 工单身份必带（agent 由此知道去云效看哪个需求）；有产物再附产物全文
          const ident = `当前工单：${id}。本会话历史中出现的其他工单号与本任务无关，一切以 ${id} 为准（云效 workItemId 用 yunxiao_call/search_workitems 按编号查询）。`;
          const summary = priorArts.map(([st, a]: [string, any]) => `【${st}${a.verdict ? ` verdict=${a.verdict}` : ""}】${(a.reply ?? "").slice(0, 8000)}`).join("\n\n");
          // 设计文档物理路径（worktree docs/）——摘要之外给 read 入口，超长设计自己读全文
          const designHint = t.worktree ? `设计文档（如需全文）：在当前工作目录 find docs/ 找文件名含 ${id} 的设计文档并 read。` : "";
          const body = priorArts.length
            ? `以下是本工单的前序产物摘要（含需求设计/审查结论），作为后续工作的上下文：\n\n${summary}\n\n${designHint}\n${ident}`
            : `${ident} 这是新工单，暂无前序产物——用户指令会指向具体任务，涉及需求内容时先查云效。`;
          injectPrefix = `${body}\n\n---\n\n`;
          appendHist(key, "system", priorArts.length ? `📎 已注入前序产物：${priorArts.map(([st]) => st).join("、")} + 工单身份（随首条消息注入）` : `📎 已注入工单身份：${id}（随首条消息注入）`);
        }
        // Hermes 同款：运行中插话 → 进 kernel 队列（卡片可视化，可删/上移），idle 后按序发出
        // /clear 特殊处理：立即清上下文+瘦 JSON（不排队）；旧行挪进 archive 子目录（对话仍在磁盘，不占会话列表）
        if (message.trim() === "/clear" || message.trim() === "/clear --history") {
          const keepDecisions = message.trim() === "/clear";
          const next = curSeq(key) + 1;
          const oldSeq = curSeq(key);
          const old = (() => { try { return readHistFile(histFile(key, oldSeq)); } catch { return null; } })();
          const decisions = keepDecisions ? (old?.decisions ?? []) : [];
          const seed = decisions.length ? { msgs: [{ at: new Date().toISOString(), role: key.split(":")[1], who: "system", text: `📎 本工单历史口径决议（/clear 继承，与这些结论冲突时先问用户）：\n${decisions.map((d) => "- " + d).join("\n")}` } as any] } : { msgs: [] };
          writeHist(key, next, { ...seed, decisions });
          setActiveSeq(key, next);
          disposeSession(key);
          // ponytail: 旧行（>0 条消息）挪 archive 子目录——不在 /conversations 列出，磁盘可查；/clear --history 连决议都不带
          if (old && (old.msgs ?? []).length > 0) {
            try {
              const arcDir = join(HIST_DIR, "archive");
              mkdirSync(arcDir, { recursive: true });
              const oldFile = histFile(key, oldSeq);
              if (existsSync(oldFile)) renameSync(oldFile, join(arcDir, `${key.split(":")[0]}__${key.split(":")[1]}__${oldSeq}.${Date.now()}.json`));
            } catch { /* 挪不动就留着，只是列表多一条 */ }
          }
          return Response.json({ reply: "", cleared: true, seq: next });
        }
        // ⚡立即插入：先按 msgId 从等待队列摘除原条目（无论后续走 steer 还是竞态兑底，都避免 drain 双发）
        if (steer && msgId) {
          const q = pendingQueue(key);
          const qi = q.findIndex((x) => x.id === msgId);
          if (qi >= 0) q.splice(qi, 1);
        }
        if (session.agent.state.isStreaming) {
          // ⚡ steer：当前轮工具调用结束即送达（同一任务内生效，不等整个任务完成）——pi SDK 原生插话通道
          if (steer) {
            appendHist(key, "user", message, image);
            session.steer(message, toImages(image)).catch((e: any) => { lastErrorOf.set(key, e.message ?? "steer failed"); });
            return Response.json({ reply: "", steered: true });
          }
          const q = pendingQueue(key);
          q.push({ id: `q${Date.now()}${Math.random().toString(36).slice(2, 6)}`, text: message, image });
          drainQueue(key, session); // 挂后台：idle 后自动按序发
          return Response.json({ reply: "", queued: true, queue: q.map((x) => ({ id: x.id, text: x.text.slice(0, 60) })) });
        }
        // steer 竞态兑底：点击瞬间任务恰好跑完 → 落到下方普通发送路径（原队列条目已摘除，不会双发）
        // /clear：清 pi 会话上下文 + kernel 瘦 JSON（Hermes 同款语义）；旧行挪 archive，决议继承同上
        if (message.trim() === "/clear" || message.trim() === "/clear --history") {
          const keepDecisions = message.trim() === "/clear";
          const next = curSeq(key) + 1;
          const oldSeq = curSeq(key);
          const old = (() => { try { return readHistFile(histFile(key, oldSeq)); } catch { return null; } })();
          const decisions = keepDecisions ? (old?.decisions ?? []) : [];
          const seed = decisions.length ? { msgs: [{ at: new Date().toISOString(), role: key.split(":")[1], who: "system", text: `📎 本工单历史口径决议（/clear 继承，与这些结论冲突时先问用户）：\n${decisions.map((d) => "- " + d).join("\n")}` } as any] } : { msgs: [] };
          writeHist(key, next, { ...seed, decisions });
          setActiveSeq(key, next);
          disposeSession(key);
          if (old && (old.msgs ?? []).length > 0) {
            try {
              const arcDir = join(HIST_DIR, "archive");
              mkdirSync(arcDir, { recursive: true });
              const oldFile = histFile(key, oldSeq);
              if (existsSync(oldFile)) renameSync(oldFile, join(arcDir, `${key.split(":")[0]}__${key.split(":")[1]}__${oldSeq}.${Date.now()}.json`));
            } catch {}
          }
          return Response.json({ reply: "", cleared: true, seq: next });
        }
        appendHist(key, "user", message, image);
        const images = image ? [{ type: "image" as const, data: image.replace(/^data:\w+\/\w+;base64,/, ""), mimeType: image.startsWith("data:image/png") ? "image/png" : "image/jpeg" }] : undefined;
        // ponytail: 记忆每轮注入（对标 Hermes）——冷启动全量之外，每条 user 消息按消息内容检索 4 条，长会话新纠偏即时生效（写读对称）
        // mem0 不可达静默跳过（与冷启动一致）；命中不落盘 UI（渲染层 stripMemoryBlock 已剥除）
        let memPrefix = "";
        if (!isGlobalConv(key)) {
          const mc2 = ((): MemCfg | null => { try { return memCfgOf(join(WF_ROOT, "memory.json"), workspaceConfigFile(t.project ?? currentWorkspace)); } catch { return null; } })();
          if (mc2) {
            // ponytail: 检索不阻塞发送（3s 超时也嫌久）——与 prompt 竞速，慢了就本轮不带记忆
            const hits = await Promise.race([memSearch(mc2, message.slice(0, 500), 4).catch(() => []), new Promise<[]>((r) => setTimeout(() => r([] as never), 1200))]);
            if (hits.length) memPrefix = `<memory-context>\n${hits.map((h) => `- ${h.memory}`).join("\n")}\n</memory-context>\n\n`;
          }
        }
        // 异步执行：/prompt 立即返回，客户端通过 SSE 和 /history 轮询获取生成过程与结果
        // （同步等待会在 Bun idleTimeout 255s 时掐断连接——"对话莫名中断"的根因）
        // ponytail: 终态帧必发——prompt 异常路径只 lastErrorOf 不发 SSE，UI busy 永挂（借鉴 Wa-PiAgent 委派终态帧必发）
        // ponytail: watchdog 在排队期间计时会误杀未启动的会话（并发>2 时第 3 个工单等槽 >2min 即被 abort）——获槽后重置计时
        withAgentSlot(session.agent.state.model.provider, () => {
          watchTouch(key); // 获得槽位：重置看门狗起点（排队时间不计入僵死判定）
          return session.prompt(`${injectPrefix}${memPrefix}${message}`, images ? { images } : undefined).catch((e: any) => {
            const msg = e.message ?? "prompt failed";
            lastErrorOf.set(key, msg);
            emit({ key: ekey(key), type: "error", message: msg });
          })
        }, key).then(async () => { try { await session.waitForIdle(); } catch {} });
        return Response.json({ reply: "", async: true });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
};

// Task 0 安全网：路由清单快照出口（scripts/snapshot-routes.ts 消费；拆分前后 diff 必须一致）
export const routeKeys = () => Object.keys(routes).sort();

if (import.meta.main) {
  Bun.serve({
    port: PORT,
    // Windows 坑：Electron fetch("localhost") 先试 ::1，Bun 默认只绑 0.0.0.0(IPv4) → 60s 未就绪假死；显式绑全栈
    hostname: "::",
    // prompt/advance 是长请求（agent 生成数分钟），Bun 默认 idleTimeout 10s 会掐断连接（"自动断卡"根因）
    idleTimeout: 255, // Bun 上限 255s；SSE 有 15s keepAlive 不受影响
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/") return Response.redirect(`${url.origin}/ui/`, 302);
      if (url.pathname.startsWith("/ui")) {
        const file = uiFile(UI_ROOT, url.pathname);
        if (!file) return new Response("invalid path", { status: 400 });
        const asset = Bun.file(file);
        return await asset.exists() ? new Response(asset, { headers: { "content-type": contentType(file), "cache-control": file.endsWith("index.html") ? "no-cache" : "public, max-age=31536000, immutable" } }) : new Response("not found", { status: 404 });
      }
      const key = `${req.method} ${url.pathname}`;
      const h = routes[key];
      return h ? await h(req) : new Response("not found", { status: 404 });
    },
  });
  // ponytail: 单进程长驻兜底——一个漏网异步炸弹只记日志+发 SSE，不带走 9800
  process.on("uncaughtException", (e) => { console.error("[uncaught]", e); emit({ type: "error", message: `kernel 异常：${e.message}` }); });
  process.on("unhandledRejection", (e: any) => { console.error("[unhandledRejection]", e?.message ?? e); emit({ type: "error", message: `kernel 未处理拒绝：${e?.message ?? e}` }); });
  console.log(`team-pi-agent kernel → http://localhost:${PORT}`);
  currentWorkspace = initialWorkspace();
  // ponytail: 企微多频道——每个 bot 固定角色（workspace.json wecomChannels 数组），消息按频道角色路由
  try {
    const { connectAll } = await import("./channel-wecom");
    const n = connectAll(WF_ROOT, workspaceConfigFile(currentWorkspace), async (cfg, _chatId, text, reply) => {
      try {
        // "日志 " 前缀强制走 logbot（覆盖频道默认角色，任何机器人都能查日志）
        const isLog = text.startsWith("日志");
        const roleName = isLog ? "logbot" : cfg.role;
        const query = isLog ? text.slice(2).trim() : text;
        if (!query) { await reply(`用法：日志 <报错关键字 | traceId>`); return; }
        // ponytail: 频道独立会话 ticket（不混全局对话）；channel 标记供 UI 分组
        const tid = `wecom:${cfg.name}`;
        await runRole(tid, roleName);
        { const s = loadState(); const t = s.tickets[tid]; t.channel = cfg.name; if (!t.alias) t.alias = `频道 · ${cfg.name}`; t.project = currentWorkspace; saveState(s); }
        const session = sessions.get(`${tid}:${roleName}`)!;
        appendHist(`${tid}:${roleName}`, "user", text); // ponytail: 企微用户消息落瘦历史（UI /history 才能看到用户侧内容）
        await reply(`[${cfg.name}] 已收到，正在处理：${text.slice(0, 100)}`);
        // ponytail: 生成中插话走 steer（同任务内生效），避免 "already processing" 报错
        if (session.agent.state.isStreaming) {
          session.steer(query).catch((e: any) => reply(`插话失败：${e.message}`));
          await reply("⏳ 上一条还在处理，本条已并入当前任务");
          return;
        }
        await withAgentSlot(session.agent.state.model.provider, () =>
          runPromptSafe(`${tid}:${roleName}`, session, query)
        , `${tid}:${roleName}`);
        await reply((lastReplyOf.get(`${tid}:${roleName}`) ?? "（无回复）").slice(0, 4000));
      } catch (e: any) { await reply(`[${cfg.name}] 处理失败：${e.message}`); }
    });
    console.log(`wecom channels connected: ${n}`);
  } catch (e) { console.error("[wecom]", e); }
  startScheduler();
}
