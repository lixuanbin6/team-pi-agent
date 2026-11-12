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

const WF_ROOT = process.env.PI_WORKFLOWS_ROOT ?? join(homedir(), ".pi/workspaces/pi-workflows");
const STATE_FILE = join(WF_ROOT, "state.json");
const ARTIFACT_DIR = join(WF_ROOT, "artifacts");
const PORT = Number(process.env.TEAM_PI_PORT ?? 9800);
// ponytail: 桌面版由 main.cjs 注入 TEAM_PI_UI_ROOT（resources/ui）；源码跑时回落仓库 dist/ui
const UI_ROOT = process.env.TEAM_PI_UI_ROOT ?? join(import.meta.dir, "../dist/ui");
const AGENT_DIR = join(homedir(), ".pi/agent");

// .env 仅支持 KEY=VALUE（当前团队模板正是此格式）；需要引号/展开时再换 dotenv
// 凭据放仓库外一层（~/.pi/workspaces/.env）；仓库根旧位置仍读，兼容已部署机器
const envFile = [join(WF_ROOT, ".env"), join(WF_ROOT, "..", ".env")].find((x) => existsSync(x)) ?? join(WF_ROOT, "..", ".env");
if (existsSync(envFile)) for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
  const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
}

const projectConfigFile = (project: string) => join(WF_ROOT, "projects", project, "workspace.json");

// ---------- 项目记忆（mem0）----------
const MEMORY_GLOBAL_FILE = join(WF_ROOT, "memory.json");
const memCfgFor = (wFile: string): MemCfg | null => memCfgOf(MEMORY_GLOBAL_FILE, wFile);
const memCfgCurrent = (): MemCfg | null => memCfgOf(MEMORY_GLOBAL_FILE, workspaceFile());
const workspaceConfigFile = (name: string) => {
  const project = join(WF_ROOT, "projects", name, "workspace.json");
  return existsSync(project) ? project : join(WF_ROOT, "agents", name, "workspace.json");
};

// ---------- 配置（pi-workflows 仓库，MR 评审后生效）----------
type Stage = "picked" | "confirmed" | "developing" | "done" | "cased" | "testing" | "deployed";
interface StageCfg { role?: string; auto?: boolean; gate?: "human" | "review-pass" | "test-pass" }
interface RoleCfg {
  displayName: string; description?: string;
  tools: (string | { name: string; ask?: boolean })[]; cwd: "$repo" | "$worktree";
  readOnly: boolean; model: string; systemPrompt: string;
  bashAllowlist?: string[]; bashDenylist?: string[];
  skills?: string[]; // 可选：角色技能白名单（缺省=workspace 全量启用，兼容旧配置）
}
const WORKFLOW: Record<Stage, StageCfg> = JSON.parse(readFileSync(join(WF_ROOT, "workflow.json"), "utf8"));
const ROLES: Record<string, RoleCfg> = JSON.parse(readFileSync(join(WF_ROOT, "roles.json"), "utf8"));

// ponytail: NEXT 正向流转；PREV 反向回退（部署后不可退，review-pass 弹回除外）
const NEXT: Record<Stage, Stage[]> = {
  picked: ["confirmed"], confirmed: ["developing"], developing: ["done"],
  done: ["cased", "developing"], cased: ["testing"], testing: ["deployed"], deployed: [],
};
const PREV: Record<Stage, Stage[]> = {
  confirmed: ["picked"], developing: ["confirmed"], done: ["developing"],
  cased: ["done"], testing: ["cased"], deployed: ["testing"], picked: [],
};

// ---------- 会话历史（落盘，kernel 重启不丢）----------
// ponytail: 文件结构 {title?, msgs}；旧文件是纯数组，读取时兼容
interface HistMsg { at: string; role: string; who: string; text: string; image?: string }
interface HistFile { title?: string; sessionFile?: string; decisions?: string[]; msgs: HistMsg[] }
const HIST_DIR = join(WF_ROOT, "history");
const PI_SESSION_DIR = join(HIST_DIR, "sessions");
const readHistFile = (file: string): HistFile => {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  return Array.isArray(raw) ? { msgs: raw } : raw; // 旧版纯数组 → 无 title
};

function histFile(key: string, seq = 1) {
  const [ticket, roleName] = key.split(":");
  const safe = ticket.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, "_");
  // ponytail: seq=1 读旧版无后缀文件，兼容已有数据；写始终带后缀
  if (seq === 1) {
    const legacy = join(HIST_DIR, `${safe}__${roleName}.json`);
    if (existsSync(legacy)) return legacy;
  }
  return join(HIST_DIR, `${safe}__${roleName}__${seq}.json`);
}
const knowledgeRepoBase = (): string => {
  try {
    const cfg = JSON.parse(readFileSync(workspaceConfigFile(currentWorkspace), "utf8"));
    if (cfg.path && existsSync(cfg.path)) return cfg.path;
  } catch {}
  return join(WF_ROOT, "projects", currentWorkspace, "repo");
};

const activeSeqOf = new Map<string, number>();
function maxSeqInDir(key: string): number {
  if (!existsSync(HIST_DIR)) return 0;
  const [ticket, roleName] = key.split(":");
  const safe = ticket.replace(/[^a-zA-Z0-9_-]/g, "_");
  const prefix = `${safe}__${roleName}__`;
  let max = 0;
  for (const f of readdirSync(HIST_DIR)) {
    if (!f.startsWith(prefix) || !f.endsWith(".json")) continue;
    const seq = Number(f.slice(prefix.length, -5));
    if (Number.isInteger(seq)) max = Math.max(max, seq);
  }
  return max;
}
const curSeq = (key: string) => activeSeqOf.get(key) ?? Math.max(1, maxSeqInDir(key));
const loadHist = (key: string, seq = curSeq(key)): HistMsg[] => {
  try { return readHistFile(histFile(key, seq)).msgs; } catch { return []; }
};
function writeHist(key: string, seq: number, hf: HistFile) {
  mkdirSync(HIST_DIR, { recursive: true });
  writeFileSync(histFile(key, seq), JSON.stringify(hf, null, 2));
}
function appendHist(key: string, who: string, text: string, image?: string) {
  if (!text.trim() && !image) return;
  const seq = curSeq(key);
  const file = histFile(key, seq);
  let hf: HistFile = { msgs: [] };
  try { hf = readHistFile(file); } catch {}
  // ponytail: dataURL 直存瘦 JSON（~30KB/图），独立于 pi jsonl，刷新可回显
  hf.msgs.push({ at: new Date().toISOString(), role: key.split(":")[1], who, text: text.slice(0, 65536), ...(image ? { image } : {}) } as any);
  // ponytail: 纠偏即记录——user 纠偏消息时在瘦 JSON 头部累积「口径决议」，超长会话 /clear 后新会话首条 system 注入，防口径遗忘
  if (who === "user" && /(口径|不对|应该是|改成|保持一致|你对比的|其实|别用|换.*分支)/.test(text) && !text.startsWith("/")) {
    hf.decisions ??= [];
    const line = `${new Date().toISOString().slice(5, 16)} ${text.slice(0, 200)}`;
    if (!hf.decisions.includes(line)) hf.decisions.push(line);
    if (hf.decisions.length > 20) hf.decisions.splice(0, hf.decisions.length - 20);
  }
  writeHist(key, seq, hf);
}

// 旧瘦历史一次性迁入 pi SessionManager：丢掉无 user 对应的启动回复，合并同角色连续消息
export function normalizeHistory(msgs: HistMsg[]): HistMsg[] {
  const out: HistMsg[] = [];
  for (const m of msgs.filter((x) => x.text.trim())) {
    const who = m.who === "user" || m.who === "你" ? "user" : "assistant";
    if (who === "assistant" && !out.length) continue;
    const last = out[out.length - 1];
    if (last?.who === who) last.text += `\n\n${m.text}`;
    else out.push({ ...m, who });
  }
  if (out.at(-1)?.who === "user") out.pop(); // 只迁完整轮次，避免恢复后连续两个 user
  return out;
}


interface Artifact { at: string; verdict?: "PASS" | "FAIL"; ref: string; reply?: string }
interface Ticket { id: string; stage: Stage; worktree?: string; project?: string; sprint?: string; alias?: string; updatedAt: string; artifacts?: Partial<Record<Stage, Artifact>> }
interface State { tickets: Record<string, Ticket> }

const loadState = (): State => {
  if (!existsSync(STATE_FILE)) return { tickets: {} };
  const s = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  // 自愈：键为 "undefined"/无 id 字段的脏工单（来源=入口传 undefined id，如 setTicketMeta("")）——留着会让 /conversations 遍历 500
  const bad = Object.entries(s.tickets ?? {}).filter(([k, v]: [string, any]) => k === "undefined" || !v?.id);
  if (bad.length) { for (const [k] of bad) delete s.tickets[k]; saveState(s); }
  return s;
};
// ponytail: 临时文件+rename 原子替换——loadState/saveState 并发撞半截写入 JSON.parse 会炸（丢全部工单）
const saveState = (s: State) => { const tmp = STATE_FILE + ".tmp"; writeFileSync(tmp, JSON.stringify(s, null, 2)); renameSync(tmp, STATE_FILE); };
const upsert = (id: string): Ticket => {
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
  const t = s.tickets[id] ?? { id, stage: "picked" as Stage, updatedAt: "" };
  t.worktree = pathResolve(worktree); if (project) t.project = project;
  t.updatedAt = new Date().toISOString();
  s.tickets[id] = t; saveState(s);
  return t;
}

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
const AUTH_FILE = join(AGENT_DIR, "auth.json");
const MODELS_FILE = join(AGENT_DIR, "models-store.json");
const MODELS_CONFIG_FILE = join(AGENT_DIR, "models.json");

interface ProviderInfo { name: string; hasKey: boolean; baseUrl?: string; api: ProviderApi; models: { id: string; name: string; reasoning: boolean }[] }

export function listProviders(): ProviderInfo[] {
  const auth = existsSync(AUTH_FILE) ? JSON.parse(readFileSync(AUTH_FILE, "utf8")) : {};
  const store = existsSync(MODELS_FILE) ? JSON.parse(readFileSync(MODELS_FILE, "utf8")) : {};
  const config = existsSync(MODELS_CONFIG_FILE) ? JSON.parse(readFileSync(MODELS_CONFIG_FILE, "utf8")) : { providers: {} };
  const names = new Set([...Object.keys(auth), ...Object.keys(store), ...Object.keys(config.providers ?? {})]);
  return [...names].filter((n) => n !== "schemaVersion").map((name) => ({
    name,
    hasKey: Boolean(auth[name]?.key),
    baseUrl: config.providers?.[name]?.baseUrl ?? store[name]?.models?.[0]?.baseUrl,
    api: (config.providers?.[name]?.api ?? store[name]?.models?.[0]?.api ?? "openai-completions") as ProviderApi,
    models: (store[name]?.models ?? config.providers?.[name]?.models ?? []).map((m: any) => ({ id: m.id, name: m.name ?? m.id, reasoning: Boolean(m.reasoning), contextWindow: m.contextWindow, maxTokens: m.maxTokens })),
  }));
}

function saveProviderKey(name: string, apiKey: string): void {
  if (!/^[a-z0-9_-]+$/i.test(name)) throw new Error("供应商名仅限字母数字-_");
  const auth = existsSync(AUTH_FILE) ? JSON.parse(readFileSync(AUTH_FILE, "utf8")) : {};
  auth[name] = { type: "api_key", key: apiKey };
  writeFileSync(AUTH_FILE, JSON.stringify(auth, null, 2));
}

function writeCustomProviderConfig(name: string, baseUrl: string, models: ReturnType<typeof toStoredModels>, api: ProviderApi = "openai-completions") {
  const config = existsSync(MODELS_CONFIG_FILE) ? JSON.parse(readFileSync(MODELS_CONFIG_FILE, "utf8")) : { providers: {} };
  config.providers ??= {};
  const openAICompat = api === "openai-completions" ? {
    supportsFinishReason: false,
    supportsUsageInStreaming: false,
  } : undefined;
  config.providers[name] = {
    ...(config.providers[name] ?? {}),
    baseUrl: baseUrl.replace(/\/+$/, ""),
    api,
    ...(openAICompat ? { compat: { ...(config.providers[name]?.compat ?? {}), ...openAICompat } } : {}),
    models: models.map(({ id, name: modelName, reasoning, input, ...rest }) => ({ id, name: modelName, reasoning, input, ...rest })),
  };
  writeFileSync(MODELS_CONFIG_FILE, JSON.stringify(config, null, 2));
}

async function discoverProviderModels(baseUrl: string, apiKey: string, api: ProviderApi): Promise<{ endpoint: string; baseUrl: string; models: string[] }> {
  if (api === "anthropic-messages") throw new Error("Anthropic Messages 没有标准模型列表接口，请手动添加模型");
  const errors: string[] = [];
  for (const endpoint of modelEndpoints(baseUrl)) {
    try {
      const response = await fetch(endpoint, {
        headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) { errors.push(`${endpoint}: HTTP ${response.status}`); continue; }
      const ids = parseModelList(await response.json());
      if (!ids.length) { errors.push(`${endpoint}: 未返回模型`); continue; }
      return { endpoint, baseUrl: endpoint.slice(0, -"/models".length), models: ids };
    } catch (e: any) { errors.push(`${endpoint}: ${e.message}`); }
  }
  throw new Error(`获取模型失败：${errors.join("；")}`);
}

async function refreshProviderModels(name: string): Promise<{ endpoint: string; models: string[] }> {
  const providers = listProviders();
  const provider = providers.find((x) => x.name === name);
  if (!provider) throw new Error(`未知供应商 ${name}`);
  if (!provider.hasKey) throw new Error(`供应商 ${name} 未配置密钥`);
  if (!provider.baseUrl) throw new Error(`供应商 ${name} 未配置 baseUrl`);
  if (provider.api === "anthropic-messages") throw new Error("Anthropic Messages 没有标准模型列表接口，请手动添加模型");

  const auth = JSON.parse(readFileSync(AUTH_FILE, "utf8"));
  const discovered = await discoverProviderModels(provider.baseUrl, auth[name].key, provider.api);
  const store = loadStore(MODELS_FILE);
  const stored = toStoredModels(name, discovered.baseUrl, discovered.models, provider.api);
  store[name] = { ...(store[name] ?? {}), models: stored, checkedAt: Date.now() };
  writeFileSync(MODELS_FILE, JSON.stringify(store, null, 2));
  writeCustomProviderConfig(name, discovered.baseUrl, stored, provider.api);
  reloadSessions();
  return { endpoint: discovered.endpoint, models: stored.map((m) => m.id) };
}

function skillRoots(workspace = currentWorkspace): string[] {
  // ponytail: 用户级 ~/.pi/agent/skills 也算（Skill 生成器落这里；与 git-worktree-flow 等并列）
  const roots = [join(AGENT_DIR, "skills"), join(WF_ROOT, "_shared", "skills")];
  const projectSkills = join(WF_ROOT, "projects", workspace, "skills");
  const agentSkills = join(WF_ROOT, "agents", workspace, "skills");
  if (existsSync(projectSkills)) roots.push(projectSkills);
  if (existsSync(agentSkills)) roots.push(agentSkills);
  return roots;
}

function loadSkillsList(workspace = currentWorkspace) {
  const cfg = readWorkspaceSkills(workspaceConfigFile(workspace));
  const found = new Map<string, { name: string; description: string; enabled: boolean; path: string }>();
  for (const dir of skillRoots(workspace)) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const md = join(dir, name, "SKILL.md");
      if (!existsSync(md)) continue;
      const m = /^description:\s*(.+)$/m.exec(readFileSync(md, "utf8"));
      found.set(name, { name, description: m?.[1]?.replace(/^["']|["']$/g, "").slice(0, 120) ?? "", enabled: !cfg.disabled.includes(name), path: join(dir, name) });
    }
  }
  return [...found.values()];
}

// workspace.json: {"skills": {"disabled": ["log-routing"]}}
function readWorkspaceSkills(file = workspaceFile()): { disabled: string[] } {
  try { return { disabled: (JSON.parse(readFileSync(file, "utf8")).skills?.disabled ?? []) }; } catch { return { disabled: [] }; }
}
function writeWorkspaceSkills(file: string, disabled: string[]) {
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  cfg.skills = { disabled };
  writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
}

// ---------- 工作区（projects/*/ + agents/*）----------
// 目录即工作区，workspace.json 存在即合法
function listWorkspaces(): { name: string; kind: "project" | "agent" }[] {
  const out: { name: string; kind: "project" | "agent" }[] = [];
  for (const kind of ["projects", "agents"] as const) {
    const dir = join(WF_ROOT, kind);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (existsSync(join(dir, name, "workspace.json")) || kind === "agents") out.push({ name, kind: kind === "projects" ? "project" : "agent" });
    }
  }
  return out;
}

// 上次工作区持久化；首次无记录时选第一个项目，而不是写死某个项目名
const WS_CURRENT_FILE = join(WF_ROOT, "current-workspace");
function initialWorkspace(): string {
  const names = listWorkspaces();
  try { const last = readFileSync(WS_CURRENT_FILE, "utf8").trim(); if (last && names.some((w) => w.name === last)) return last; } catch {}
  return names.find((w) => w.kind === "project")?.name ?? "default";
}
let currentWorkspace = "";
const workspaceFile = () => workspaceConfigFile(currentWorkspace);

// ---------- scheduler（收编 launchd ticket_watch；单阶段工作流 + cron 触发）----------
// cron 解析用极简 5 字段匹配（分 时 日 月 周），足够 */30 与每日场景；不引库
interface SchedTask { name: string; cron: string; role: string; prompt: string; enabled: boolean; title?: string; assignee?: string; planStart?: string; planEnd?: string; status?: string; lastRun?: { at: string; reply: string; ok: boolean }; history?: { at: string; ok: boolean; reply: string }[] }
const SCHED_FILE = join(WF_ROOT, "schedule.json");
const loadSched = (): Record<string, SchedTask> =>
  existsSync(SCHED_FILE) ? JSON.parse(readFileSync(SCHED_FILE, "utf8")) : {};
const saveSched = (t: Record<string, SchedTask>) => writeFileSync(SCHED_FILE, JSON.stringify(t, null, 2));

function cronMatches(cron: string, d: Date): boolean {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return false;
  const vals = [d.getMinutes(), d.getHours(), d.getDate(), d.getMonth() + 1, d.getDay()];
  return f.every((p, i) => {
    if (p === "*") return true;
    if (p.startsWith("*/")) return vals[i] % Number(p.slice(2)) === 0;
    return p.split(",").some((x) => Number(x) === vals[i]);
  });
}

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
    "GET /history": (req) => {
      const url = new URL(req.url);
      const id = url.searchParams.get("id") ?? "";
      const role = url.searchParams.get("role") ?? "";
      const seq = Number(url.searchParams.get("seq") ?? "0") || undefined;
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      const session = sessions.get(key);
      // 存量消息剥离 <memory-context> 块（模型曾复述系统注入内容，界面不展示）
      const clean = (msgs: { who: string; text: string }[]) => msgs.map((m) => ({ ...m, text: m.text.replace(/<memory-context>[\s\S]*?<\/memory-context>/g, "").trim() }));
      const hist = clean(loadHist(key, seq));
      // 刷新后不丢生成中的内容：会话 streaming 时，取 SessionManager 里未闭合的 assistant 消息
      let streaming: { busy: boolean; text: string; model?: string } | undefined;
      if (session?.agent.state.isStreaming) {
        const msgs = session.sessionManager.buildSessionContext().messages as any[];
        const last = msgs[msgs.length - 1];
        const text = Array.isArray(last?.content)
          ? last.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("")
          : "";
        const m = session.agent.state.model;
        streaming = { busy: true, text, model: m ? `${m.provider}/${m.id}` : undefined };
      }
      return Response.json({ msgs: hist, ...(streaming ? { streaming } : { busy: session?.agent.state.isStreaming ?? false }) });
    },
    "GET /conversations": () => {
      if (!existsSync(HIST_DIR)) return Response.json([]);
      const s = loadState();
      const out: any[] = [];
      // ponytail: state 锚定解析——每票 × 角色 组合出候选文件名（与 histFile 同规则），中文 id 兼容
      for (const t of Object.values(s.tickets)) {
        const safe = t.id.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, "_");
        // ponytail: wecom 频道票的历史文件名含中文频道名（旧规则未折叠），按「频道名 + __role」前缀匹配
        const chanName = t.channel ?? (t.alias ?? "").replace(/^频道 · /, "");
        for (const roleName of Object.keys(ROLES)) {
          const files = readdirSync(HIST_DIR).filter((x) => x.endsWith(".json") && (x.startsWith(`${safe}__${roleName}`) || (chanName && x.startsWith(`wecom__${chanName}`))));
          for (const f of files) {
            const legacy = f.startsWith("wecom__"); // 旧命名无 role 段
            const seq = Number((/__([\d+]+)\.json$/.exec(f) || [])[1] ?? 1);
            let hf: HistFile;
            try { hf = readHistFile(join(HIST_DIR, f)); } catch { continue; }
            const msgs = hf.msgs ?? [];
            const last = msgs[msgs.length - 1];
            const updatedAt = last?.at ?? statSync(join(HIST_DIR, f)).mtime.toISOString();
            out.push({ id: t.id, role: legacy ? "developer" : roleName, seq, project: t.project ?? currentWorkspace, channel: t.channel, title: hf.title, count: msgs.length, updatedAt: String(updatedAt), preview: String(last?.text ?? "").slice(0, 60) ?? "新对话" });
          }
        }
      }
      // ponytail: 去重（同 id+role+seq 只留一条）
      const seen = new Set<string>();
      const dedup = out.filter((c) => { const k = `${c.id}:${c.role}:${c.seq}`; if (seen.has(k)) return false; seen.add(k); return true; });
      dedup.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return Response.json(dedup);
    },
    "POST /conversations/new": async (req) => {
      const { id, role } = await req.json();
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      // ponytail: 空线复用——最新历史线没有消息时直接返回它，防看板点「对话」/连点新对话堆一排空会话
      const latest = maxSeqInDir(key);
      if (latest >= 1) {
        try {
          if (!(readHistFile(histFile(key, latest)).msgs ?? []).length) { activeSeqOf.set(key, latest); return Response.json({ ok: true, seq: latest, reused: true }); }
        } catch { /* 文件坏了走正常新建 */ }
      }
      const next = maxSeqInDir(key) + 1;
      activeSeqOf.set(key, next);
      writeHist(key, next, { msgs: [] });
      // 运行中的会话切到新线不打断：内核侧 agent 继续跑，只是 UI 视图换线
      const sess = sessions.get(key);
      if (sess && !sess.agent.state.isStreaming) { sess.dispose(); sessions.delete(key); lastReplyOf.delete(key); lastErrorOf.delete(key); }
      return Response.json({ ok: true, seq: next });
    },
    "DELETE /conversations": async (req) => {
      const { id, role, seq } = await req.json();
      if (!id || !role || !seq) return Response.json({ error: "id、role、seq 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      const file = histFile(key, Number(seq));
      if (!existsSync(file)) return Response.json({ error: "会话不存在" }, { status: 404 });
      const nativeFile = readHistFile(file).sessionFile;
      if (curSeq(key) === Number(seq)) {
        activeSeqOf.delete(key);
        disposeSession(key);
      }
      // ponytail: rename 进回收站（同盘原子），误删可从 /trash 恢复；不自动清理，真满了再说
      const trashDir = join(HIST_DIR, "trash");
      mkdirSync(trashDir, { recursive: true });
      const stamp = Date.now();
      const base = `${id}__${role}__${seq}`;
      renameSync(file, join(trashDir, `${base}.${stamp}.json`));
      if (nativeFile && pathResolve(nativeFile).startsWith(`${pathResolve(PI_SESSION_DIR)}/`) && existsSync(nativeFile)) {
        renameSync(nativeFile, join(trashDir, `${base}.${stamp}.jsonl`));
      }
      return Response.json({ ok: true });
    },
    "POST /conversations/select": async (req) => {
      const { id, role, seq } = await req.json();
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      if (!existsSync(histFile(key, seq))) return Response.json({ error: "会话不存在" }, { status: 404 });
      activeSeqOf.set(key, seq);
      // 运行中的会话切走不打断（并行多对话核心语义）：内核侧 agent 继续跑，切回时 /history streaming 恢复
      // 仅同 key 且未在跑的旧会话才销毁
      const sess = sessions.get(key);
      if (sess && !sess.agent.state.isStreaming) { sess.dispose(); sessions.delete(key); lastReplyOf.delete(key); lastErrorOf.delete(key); }
      return Response.json({ ok: true, seq });
    },
    "POST /conversations/rename": async (req) => {
      const { id, role, seq, title } = await req.json();
      if (!id || !role || !seq || !String(title ?? "").trim()) return Response.json({ error: "id、role、seq、title 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      const file = histFile(key, Number(seq));
      if (!existsSync(file)) return Response.json({ error: "会话不存在" }, { status: 404 });
      const hf = readHistFile(file);
      hf.title = String(title).trim().slice(0, 60);
      writeFileSync(file, JSON.stringify(hf, null, 2));
      return Response.json({ ok: true, title: hf.title });
    },
    "GET /state": () => Response.json({ ...JSON.parse(readFileSync(STATE_FILE, "utf8")), busy: busyList() }),
    // 会话上下文用量：{tokens, contextWindow, percent}（pi getContextUsage 现成）
    // 未跑过 prompt 的会话（sessions 无键）用模型默认 ctx + tokens 0，而不是隐藏——UI 始终可见剩余预算
    "GET /context": (req) => {
      const id = new URL(req.url).searchParams.get("id");
      const role = new URL(req.url).searchParams.get("role");
      const session = id && role ? sessions.get(`${id}:${role}`) : undefined;
      const u = session?.getContextUsage();
      if (u) return Response.json({ tokens: u.tokens, contextWindow: u.contextWindow, percent: u.percent });
      const modelName = (session?.agent.state.model?.id ?? ROLES[role!]?.model.split(":")[0]) || "";
      const store = loadStore(MODELS_FILE);
      const provider = session?.agent.state.model?.provider ?? Object.keys(store).find((n) => (store[n]?.models ?? []).some((m: any) => m.id === modelName)) ?? "";
      const mw = (store[provider]?.models ?? []).find((m: any) => m.id === modelName);
      // 内置注册表模型（如 zai/glm-5.2）models-store 无记录但 pi 自带 contextWindow；会话存在时优先取
      const fallbackWindow = session?.agent.state.model?.contextWindow ?? mw?.contextWindow ?? 0;
      return Response.json({ tokens: 0, contextWindow: fallbackWindow, percent: fallbackWindow ? 0 : null });
    },
    // 产物只读：state.json 已有全部字段（ref/reply/verdict），差一个端点
    "GET /artifacts": (req) => {
      const id = new URL(req.url).searchParams.get("id");
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      return Response.json(loadState().tickets[id]?.artifacts ?? {});
    },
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
    "GET /roles": () => Response.json(ROLES),
    // ponytail: 角色可配置（参照 Wa-PiAgent）——保存即热生效（ROLES 对象原位替换），roles.json 落盘
    "POST /roles/save": async (req) => {
      const { name, role } = await req.json();
      if (!name || !role?.displayName || !Array.isArray(role.tools) || !role.systemPrompt || !role.model) {
        return Response.json({ error: "name、displayName、tools、systemPrompt、model 必填" }, { status: 400 });
      }
      const p = join(WF_ROOT, "roles.json");
      const all = JSON.parse(readFileSync(p, "utf8"));
      const store = all.roles ?? all;
      store[name] = { displayName: role.displayName, ...(role.description ? { description: role.description } : {}), tools: role.tools, cwd: role.cwd ?? "$repo", readOnly: Boolean(role.readOnly), model: role.model, systemPrompt: role.systemPrompt, ...(role.bashDenylist?.length ? { bashDenylist: role.bashDenylist } : {}) };
      writeFileSync(p, JSON.stringify(all, null, 1) + "\n");
      for (const k of Object.keys(ROLES)) if (!store[k]) delete ROLES[k];
      Object.assign(ROLES, store);
      return Response.json({ ok: true, roles: Object.keys(ROLES) });
    },
    "POST /roles/delete": async (req) => {
      const { name } = await req.json();
      const p = join(WF_ROOT, "roles.json");
      const all = JSON.parse(readFileSync(p, "utf8"));
      const store = all.roles ?? all;
      if (!store[name]) return Response.json({ error: `角色 ${name} 不存在` }, { status: 404 });
      delete store[name]; delete ROLES[name];
      writeFileSync(p, JSON.stringify(all, null, 1) + "\n");
      return Response.json({ ok: true });
    },
    // 回收站：删除的会话可列出/恢复
    "GET /trash": () => {
      const dir = join(HIST_DIR, "trash");
      if (!existsSync(dir)) return Response.json([]);
      return Response.json(readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => {
        // 文件名 HLKCRM-3809__analyst__2.178799....json（role 段不含 __）
        const m = /^(.*)__([a-z]+)__(\d+)\.(\d+)\.json$/i.exec(f);
        let title = "";
        try { title = readHistFile(join(dir, f)).title ?? ""; } catch {}
        return { file: f, id: m?.[1] ?? f, role: m?.[2] ?? "", seq: Number(m?.[3] ?? 0), at: Number(m?.[4] ?? 0), title };
      }));
    },
    "POST /trash/restore": async (req) => {
      const { file } = await req.json();
      const dir = join(HIST_DIR, "trash");
      const src = join(dir, file);
      if (!file || !existsSync(src)) return Response.json({ error: "回收站无此文件" }, { status: 404 });
      // 0 条空线不恢复（恢复只会制造幽灵条目）
      try { if ((readHistFile(src).msgs ?? []).length === 0) return Response.json({ error: "空会话无需恢复" }, { status: 400 }); } catch {}
      const base = file.replace(/\.\d+\.json$/, "");
      const jsonlSrc = src.replace(/\.json$/, ".jsonl");
      // 会话已存在同名 → seq 递增避让
      const m = /^(.*)__([a-z]+)__(\d+)$/i.exec(base);
      const id = m?.[1] ?? base, role = m?.[2] ?? "";
      let seq = maxSeqInDir(`${id}:${role}`) + 1;
      const destHist = histFile(`${id}:${role}`, seq);
      renameSync(src, destHist);
      if (existsSync(jsonlSrc)) renameSync(jsonlSrc, join(PI_SESSION_DIR, `${base}__s${seq}.jsonl`));
      // 更新恢复后的 sessionFile 指向
      const hf = readHistFile(destHist);
      if (hf.sessionFile) { hf.sessionFile = join(PI_SESSION_DIR, `${base}__s${seq}.jsonl`); writeHist(`${id}:${role}`, seq, hf); }
      return Response.json({ ok: true, id, role, seq });
    },
    // 消息队列卡片：查看/上移/删除 busy 会话的 pending 插话
    "GET /queue": (req) => {
      const id = new URL(req.url).searchParams.get("id");
      const role = new URL(req.url).searchParams.get("role");
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      return Response.json(pendingQueue(`${id}:${role}`).map((x) => ({ id: x.id, text: x.text.slice(0, 120) })));
    },
    "POST /queue/move": async (req) => {
      const { id, role, msgId } = await req.json();
      const q = pendingQueue(`${id}:${role}`);
      const i = q.findIndex((x) => x.id === msgId);
      if (i > 0) { const [m] = q.splice(i, 1); q.unshift(m); }
      return Response.json({ ok: true });
    },
    "DELETE /queue": async (req) => {
      const { id, role, msgId } = await req.json();
      const q = pendingQueue(`${id}:${role}`);
      const i = q.findIndex((x) => x.id === msgId);
      if (i >= 0) q.splice(i, 1);
      return Response.json({ ok: true });
    },
    "POST /pin": async (req) => {
      const { id, worktree, project } = await req.json();
      const exist = loadState().tickets[id];
      if (exist && (exist.project ?? currentWorkspace) !== (project ?? currentWorkspace)) {
        return Response.json({ error: `工单 ${id} 已属于项目 ${exist.project ?? currentWorkspace}。同一需求在另一项目请用该端自己的云效子任务号建票（如前端 4088），再用「关联工单」互相绑定` }, { status: 409 });
      }
      // 不传 worktree 时：项目配置的 path（本机已有目录）→ 项目 repo，逐级兜底——建单只需填工单号
      const pname = project ?? currentWorkspace;
      let cfgPath: string | undefined;
      try { cfgPath = JSON.parse(readFileSync(projectConfigFile(pname), "utf8"))?.path; } catch {}
      const wt = worktree || cfgPath || join(WF_ROOT, "projects", pname, "repo");
      if (!existsSync(pathResolve(wt))) return Response.json({ error: `worktree 路径不存在：${wt}` }, { status: 400 });
      const pinned = pinWorktree(id, wt, project);
      if (/^HLKCRM-\d+$/.test(id)) autoPairRelated(id).then((paired) => { if (paired.length) emit({ type: "yunxiao-draft", pending: false }); }).catch(() => {});
      // F1：建单即自动触发 picked 分析（异步跑，不阻塞建单响应；已有产物或 busy 则跳过）
      if (!busyTickets.has(id) && !loadState().tickets[id]?.artifacts?.picked) {
        // picked 配置在 workflow.json 有 role=analyst，但 /pin 阶段 stage 尚是 picked，直接以 analyst 召唤
        (async () => {
          try {
            await runRole(id, "analyst");
            const session = sessions.get(`${id}:analyst`);
            if (session) await session.prompt(`分析云效需求 ${id}：用 yunxiao_call 查询工单内容与 PRD，结合代码现状产出后端设计要点（写入回复）。`);
          } catch (e: any) { emit({ key: `${id}:analyst`, type: "error", message: `自动分析失败: ${e.message}` }); }
        })();
      }
      return Response.json(pinned);
    },
    // 一键建独立 worktree + feature 分支（并行开发隔离；幂等）
    "POST /worktree": async (req) => {
      const { id } = await req.json();
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      const t = upsert(id);
      if (t.stage === "deployed") return Response.json({ error: "已部署工单不再创建工作区" }, { status: 409 });
      const pname = t.project ?? currentWorkspace;
      const repoDir = join(WF_ROOT, "projects", pname, "repo");
      if (!existsSync(join(repoDir, ".git"))) return Response.json({ error: `项目 ${pname} 无 repo（${repoDir}）` }, { status: 400 });
      const wtDir = join(WF_ROOT, "projects", pname, "worktrees", id);
      // ponytail: 分支名对齐团队规范（参照远程 feature/v39_*_lixb）：sprint 存在时 {sprint}_{工单号}_lixb，否则 feature/wip_<工单号>
      const branch = t.sprint ? `feature/${t.sprint}_${id}_lixb` : `feature/wip_${id}`;
      const { execFileSync } = await import("node:child_process");
      const git = (args: string[], check = true): string => {
        try { return execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }); }
        catch (e: any) { if (check) throw new Error(`git ${args[0]} 失败: ${(e.stderr ?? e.message ?? "").slice(0, 200)}`); return ""; }
      };
      // 幂等：已有该工单的 worktree 直接返回（git 会把路径规范化为 /private/...，用 pathResolve 对齐）
      const list = git(["worktree", "list", "--porcelain"], false);
      let wanted = wtDir; try { wanted = realpathSync(wtDir); } catch {}
      if (list.split("\n").some((l) => l.startsWith("worktree ") && (() => { try { return realpathSync(l.slice(9)) === wanted; } catch { return false; } })())) return Response.json(pinWorktree(id, wtDir, pname));
      // 幂等：分支已存在（上次删了目录没删分支）→ 复用，否则新建
      const hasBranch = git(["branch", "--list", branch], false).trim();
      if (!hasBranch) {
        const wsCfg = (() => { try { return JSON.parse(readFileSync(workspaceFile(), "utf8")); } catch { return {}; } })();
        const base = wsCfg.worktreeBaseBranch ?? "main";
        git(["fetch", "origin", base], false);
        const hasRemote = git(["branch", "--list", "-r", `origin/${base}`], false).trim();
        git(hasRemote ? ["worktree", "add", "-b", branch, wtDir, `origin/${base}`] : ["worktree", "add", "-b", branch, wtDir]);
      } else {
        let r = git(["worktree", "add", wtDir, branch], false);
        if (!existsSync(wtDir)) { git(["worktree", "prune"]); r = git(["worktree", "add", wtDir, branch]); }
      }
      if (!existsSync(wtDir)) return Response.json({ error: "worktree 创建失败（见 kernel 日志）" }, { status: 500 });
      // codegraph 共享主索引：symlink 主 repo 的 .codegraph（只读查询够用，agent 不重建索引）
      const mainGraph = join(repoDir, ".codegraph");
      if (existsSync(mainGraph)) { try { symlinkSync(mainGraph, join(wtDir, ".codegraph"), "dir"); } catch {} }
      return Response.json({ ...pinWorktree(id, wtDir, pname), branch });
    },
    // 清理 worktree（MR 合并后）：remove 目录 + 删分支，confirm 防误触
    "POST /worktree/cleanup": async (req) => {
      const { id, confirm } = await req.json();
      if (!confirm) return Response.json({ error: "清理 worktree 需 confirm:true" }, { status: 400 });
      const t = loadState().tickets[id];
      if (!t?.worktree) return Response.json({ error: `工单 ${id} 未钉 worktree` }, { status: 404 });
      const pname = t.project ?? currentWorkspace;
      const repoDir = join(WF_ROOT, "projects", pname, "repo");
      if (busyTickets.has(id)) return Response.json({ error: `工单 ${id} 阶段执行中` }, { status: 409 });
      const { execFileSync } = await import("node:child_process");
      try {
        execFileSync("git", ["worktree", "remove", t.worktree, "--force"], { cwd: repoDir, encoding: "utf8" });
        const branch = execFileSync("git", ["branch", "--show-current"], { cwd: t.worktree, encoding: "utf8" }).trim();
        if (branch) { try { execFileSync("git", ["branch", "-D", branch], { cwd: repoDir, encoding: "utf8" }); } catch {} }
      } catch (e: any) { return Response.json({ error: `清理失败: ${(e.stderr ?? e.message ?? "").slice(0, 200)}` }, { status: 500 }); }
      const s = loadState(); s.tickets[id]!.worktree = undefined; saveState(s);
      sessions.get(`${id}:developer`)?.dispose(); sessions.delete(`${id}:developer`);
      return Response.json({ ok: true });
    },
    "POST /meta": async (req) => {
      const { id, sprint, alias, related, archived, planStart, planEnd, yxStatus } = await req.json();
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      // ponytail: related 传数组=全量替换（[] 即解除关联）；undefined=不改
      if (Array.isArray(related)) {
        const s = loadState();
        const t = s.tickets[id];
        if (!t) return Response.json({ error: `未知工单 ${id}` }, { status: 404 });
        t.related = related.map(String).filter((x: string) => s.tickets[x] && x !== id);
        t.updatedAt = new Date().toISOString();
        saveState(s);
        return Response.json(t);
      }
      return Response.json(setTicketMeta(id, { sprint, alias, archived, planStart, planEnd, yxStatus }));
    },
    // 云效写闸门：agent 起草 → 人 confirm（签发一次性 5min 写令牌）→ 扩展放行 create/update
"GET /yunxiao/children": async (req) => {
  const serial = new URL(req.url).searchParams.get("id") ?? "";
  if (!/^HLKCRM-\d+$/.test(serial)) return Response.json({ items: [] });
  const cached = yxChildCache.get(serial);
  if (cached && Date.now() - cached.at < 5 * 60_000) return Response.json({ items: cached.items });
  const tok = process.env.YUNXIAO_ACCESS_TOKEN ?? "";
  const cfg = (() => { try { return JSON.parse(process.env.YUNXIAO_SPACE_CONFIG ?? "{}"); } catch { return {}; } })();
  const org: string = cfg.orgId ?? "68b533edefefeec54ed622b6";
  const space: string = cfg.spaceId ?? "f9464a01e909d4da2a63b54e5d";
  const H = { "x-yunxiao-token": tok, "content-type": "application/json" };
  const base = `https://openapi-rdc.aliyuncs.com/oapi/v1/projex/organizations/${org}`;
  const cond = (sn: string) => JSON.stringify({ conditionGroups: [[{ className: "string", fieldIdentifier: "serialNumber", format: "input", operator: "CONTAINS", toValue: null, value: [sn] }]] });
  try {
    // 全局搜索定位工单：需求在 Req，开发/子任务在 Task——逐类试（分类型循环会 400 只对 relationRecords 成立）
    let parentId = "";
    for (const cat of ["Req", "Task"]) {
      const r: any = await (await fetch(`${base}/workitems:search`, { method: "POST", headers: H, body: JSON.stringify({ spaceId: space, category: cat, conditions: cond(serial) }) })).json();
      const found: any[] = Array.isArray(r) ? r : (r.workitems ?? r.items ?? []);
      parentId = found.find((x: any) => x.serialNumber === serial)?.id ?? "";
      if (parentId) break;
    }
    if (!parentId) return Response.json({ items: [] });
    // ponytail: drill=1（子项下钻）只认 SUB——PARENT 会把爹当儿子带回来
    const relTypes = new URL(req.url).searchParams.has("drill") ? ["SUB"] : ["SUB", "PARENT", "ASSOCIATED"];
    const kids: Record<string, unknown>[] = [];
    for (const rt of relTypes) {
      const rels: any[] = await (await fetch(`${base}/workitems/${parentId}/relationRecords?relationType=${rt}`, { headers: H })).json();
      for (const rel of rels ?? []) {
        if (rel.resourceId === parentId || kids.some((k: any) => k._id === rel.resourceId)) continue;
        const w: any = await (await fetch(`${base}/workitems/${rel.resourceId}`, { headers: H })).json().then((d) => d?.workitem ?? d).catch(() => null);
        if (!w?.serialNumber) continue;
        kids.push({ _id: w.id, serial: w.serialNumber, subject: w.subject, status: w.status?.displayName ?? "", assignee: w.assignedTo?.name ?? "", url: `https://devops.aliyun.com/projex/project/${space}/workitem/${w.id}` });
      }
      if (kids.length) break; // SUB 命中即子项，不再兜底
    }
    const items = kids.map(({ _id, ...rest }) => rest);
    yxChildCache.set(serial, { at: Date.now(), items });
    return Response.json({ items });
  } catch (e: any) { return Response.json({ items: [], error: e.message }); }
},
// ponytail: 云效状态镜像回写端点——UI 下拉变更时调；同步 REST 回写云效（状态流转低风险，不走写闸门）
"POST /meta/yxsync": async (req) => {
  const { id, yxStatus } = await req.json();
  if (!id || !yxStatus) return Response.json({ error: "id 与 yxStatus 必填" }, { status: 400 });
  const r = await syncYunxiaoStatus(id, String(yxStatus));
  return Response.json(r, { status: r.ok ? 200 : 400 });
},
// ponytail: /ask、/yunxiao/state、/yunxiao/discard、/yunxiao/confirm、DELETE /tickets 的唯一实现见下方（此前重复键，前者被后者静默覆盖——已删）
    "GET /apitest": () => {
      const cfg0 = (() => { try { return JSON.parse(readFileSync(workspaceFile(), "utf8")); } catch { return {}; } })().apiTest ?? null;
      const ready = cfg0 ? Boolean(process.env[cfg0.userEnv ?? ""] && process.env[cfg0.passEnv ?? ""]) : false;
      return Response.json({ cfg: cfg0, credReady: ready });
    },
"POST /apitest": async (req) => {
      try {
        const { cfg: cfg0 } = await req.json();
        if (!cfg0 || !cfg0.baseUrl || !cfg0.loginPath) return Response.json({ error: "baseUrl 和 loginPath 必填" }, { status: 400 });
        const wFile = workspaceFile();
        const wsCfg = (() => { try { return JSON.parse(readFileSync(wFile, "utf8")); } catch { return {}; } })();
        wsCfg.apiTest = { ...wsCfg.apiTest, ...cfg0 };
        // 启用 api-test 连接器（没配过就补一条）
        if (!wsCfg.mcp?.some((x: McpConnector) => x.name === "api-test")) {
          wsCfg.mcp = [...(wsCfg.mcp ?? []), { name: "api-test", path: "_shared/extensions/api-test-mcp.ts", enabled: true }];
        } else {
          wsCfg.mcp = wsCfg.mcp.map((x: McpConnector) => x.name === "api-test" ? { ...x, enabled: true } : x);
        }
        writeFileSync(wFile, JSON.stringify(wsCfg, null, 2) + "\n");
        return Response.json({ ok: true, cfg: wsCfg.apiTest });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
"POST /apitest/test": async () => {
      const steps: { step: string; ok: boolean; message: string }[] = [];
      const wsCfg = (() => { try { return JSON.parse(readFileSync(workspaceFile(), "utf8")); } catch { return {}; } })();
      const c = wsCfg.apiTest;
      steps.push({ step: "配置", ok: Boolean(c?.baseUrl && c?.loginPath), message: c ? `${c.baseUrl}${c.loginPath}` : "workspace.json 无 apiTest 节" });
      if (!c) return Response.json({ ok: false, steps });
      const user = process.env[c.userEnv ?? ""], pass = process.env[c.passEnv ?? ""];
      steps.push({ step: "凭据", ok: Boolean(user && pass), message: user && pass ? `${c.userEnv}/${c.passEnv} 就绪` : `.env 缺 ${c.userEnv ?? "?"}/${c.passEnv ?? "?"}` });
      if (!user || !pass) return Response.json({ ok: false, steps });
      try {
        const r = await fetch(c.baseUrl + c.loginPath, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ [c.userKey ?? "username"]: user, [c.passKey ?? "password"]: pass, ...(c.extraBody ? JSON.parse(c.extraBody) : {}) }), signal: AbortSignal.timeout(20000) });
        const body = await r.json().catch(() => ({}));
        const dig = (o: unknown, path: string) => path.split(".").reduce<unknown>((x, k) => (x && typeof x === "object" ? (x as any)[k] : undefined), o);
        const tok = dig(body, c.tokenField ?? "data.token");
        steps.push({ step: "登录", ok: r.ok && Boolean(tok), message: r.ok ? (tok ? `HTTP ${r.status}，token 已取到` : `HTTP ${r.status}，但 ${c.tokenField ?? "data.token"} 没取到`) : `HTTP ${r.status}` });
        if (r.ok && tok && c.probePath) {
          const dig = (o: unknown, path: string) => path.split(".").reduce<unknown>((x, k) => (x && typeof x === "object" ? (x as any)[k] : undefined), o);
          const uid = String(dig(body, "content.userId") ?? dig(body, "data.userId") ?? "");
          const mid = String(dig(body, "content.merchantId") ?? dig(body, "data.merchantId") ?? "");
          const h2: Record<string, string> = { [c.tokenHeader ?? "Authorization"]: `${c.tokenPrefix ?? "Bearer "}${tok}` };
          if (uid) h2.userId = uid;
          if (mid) h2.merchantId = mid;
          const r2 = await fetch(c.baseUrl + c.probePath, { headers: h2, signal: AbortSignal.timeout(20000) });
          steps.push({ step: "探活", ok: r2.ok, message: `GET ${c.probePath} → HTTP ${r2.status}` });
        }
      } catch (e: any) { steps.push({ step: "登录", ok: false, message: e.message }); }
      return Response.json({ ok: steps.every((s) => s.ok), steps });
    },
        "GET /wecom-channels": () => {
      try { const ws = JSON.parse(readFileSync(workspaceConfigFile(currentWorkspace), "utf8")); return Response.json({ channels: ws.wecomChannels ?? [] }); }
      catch { return Response.json({ channels: [] }); }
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
"GET /yunxiao/draft": () => Response.json(process.env.YUNXIAO_WRITE_DRAFT ? JSON.parse(process.env.YUNXIAO_WRITE_DRAFT) : null),
    "POST /projects/delete": async (req) => {
      const { name, confirm } = await req.json();
      if (!name || !confirm) return Response.json({ error: "name 与 confirm:true 必填" }, { status: 400 });
      const dir = join(WF_ROOT, "projects", String(name));
      if (!existsSync(dir)) return Response.json({ error: `项目 ${name} 不存在` }, { status: 400 });
      const isCurrent = name === currentWorkspace;
      const cfg = (() => { try { return JSON.parse(readFileSync(join(dir, "workspace.json"), "utf8")); } catch { return {}; } })();
      const isPathMode = Boolean(cfg.path);
      if (!isPathMode) {
        const { rmSync } = await import("node:fs");
        rmSync(dir, { recursive: true, force: true });
      } else {
        for (const f of ["workspace.json", ".DS_Store"]) { try { (await import("node:fs")).unlinkSync(join(dir, f)); } catch {} }
        for (const sub of ["worktrees", "knowledge"]) { try { (await import("node:fs")).rmSync(join(dir, sub), { recursive: true, force: true }); } catch {} }
      }
      reloadSessions();
      if (isCurrent) {
        const rest = listWorkspaces().filter((w: any) => w.name !== name);
        currentWorkspace = rest[0]?.name ?? "";
        writeFileSync(WS_CURRENT_FILE, currentWorkspace + "\n");
        reloadSessions();
      }
      return Response.json({ ok: true, removedDir: !isPathMode });
    },
    "GET /yunxiao/state": () => {
      const draft = process.env.YUNXIAO_WRITE_DRAFT ? JSON.parse(process.env.YUNXIAO_WRITE_DRAFT) : null;
      const until = Number(process.env.YUNXIAO_TOKEN_UNTIL ?? 0);
      return Response.json({ pending: !!draft, tool: draft?.tool ?? null, subject: draft?.args?.subject ?? null, until: until > Date.now() ? until : 0, src: draft ? yunxiaoDraftSrc : "" });
    },
    "POST /yunxiao/discard": () => { delete process.env.YUNXIAO_WRITE_DRAFT; emit({ type: "yunxiao-draft", pending: false }); return Response.json({ ok: true }); },
    "POST /yunxiao/confirm": async (req) => {
      const { ok } = await req.json().catch(() => ({ ok: false }));
      if (!ok || !process.env.YUNXIAO_WRITE_DRAFT) return Response.json({ issued: false });
      delete process.env.YUNXIAO_WRITE_DRAFT;
      process.env.YUNXIAO_TOKEN_UNTIL = String(Date.now() + 10 * 60_000);
      emit({ type: "yunxiao-draft", pending: false });
      return Response.json({ issued: true, expiresInSec: 600 });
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
    // 移除工单：只摘出状态机；历史/产物留盘（防误删，真要清再说）
    "DELETE /tickets": async (req) => {
      const { id } = await req.json();
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      if (busyTickets.has(id)) return Response.json({ error: `工单 ${id} 阶段执行中，禁止移除` }, { status: 409 });
      const s = loadState();
      if (!s.tickets[id]) return Response.json({ error: `未知工单 ${id}` }, { status: 404 });
      delete s.tickets[id]; saveState(s);
      for (const [key, sess] of sessions) if (key.split(":")[0] === id) { sess.dispose(); sessions.delete(key); }
      return Response.json({ ok: true });
    },
    "GET /projects/scan": (req) => {
      // ponytail: 浏览起点默认 <home>/workspace（无则 home），平台自适应（Windows 不存在该目录时回落 home）
      const home = homedir();
      const fallback = [join(home, "workspace"), home].find((d) => existsSync(d))!;
      const root = pathResolve(new URL(req.url).searchParams.get("root") || fallback);
      if (!existsSync(root)) return Response.json({ error: `目录不存在：${root}` }, { status: 400 });
      const parent = pathResolve(root, "..");
      let dirs: { name: string; git: boolean }[] = [];
      try { for (const d of readdirSync(root, { withFileTypes: true })) if (d.isDirectory() && !d.name.startsWith(".")) dirs.push({ name: d.name, git: existsSync(join(root, d.name, ".git")) }); } catch {}
      // ponytail: 截断 300 条；真要浏览巨型目录再说
      dirs.sort((a, b) => Number(b.git) - Number(a.git) || a.name.localeCompare(b.name));
      return Response.json({ root, parent, dirs: dirs.slice(0, 300) });
    },
    "POST /projects/create": async (req) => {
      const { name, repo, path, baseBranch } = await req.json();
      if (!name || !/^[a-zA-Z0-9][\w.-]*$/.test(name)) return Response.json({ error: "项目名必填，且只能含字母数字 . - _" }, { status: 400 });
      if (path && !existsSync(pathResolve(String(path)))) return Response.json({ error: `路径不存在：${path}` }, { status: 400 });
      const dir = join(WF_ROOT, "projects", name);
      mkdirSync(dir, { recursive: true });
      const cfgFile = join(dir, "workspace.json");
      if (existsSync(cfgFile)) return Response.json({ error: `项目 ${name} 已存在` }, { status: 409 });
      if (repo && !path) {
        const { execFileSync } = await import("node:child_process");
        try { execFileSync("git", ["clone", String(repo), join(dir, "repo")], { encoding: "utf8", timeout: 600_000 }); }
        catch (e: any) { (await import("node:fs")).rmSync(dir, { recursive: true, force: true }); return Response.json({ error: `clone 失败: ${(e.stderr ?? e.message ?? "").slice(0, 200)}` }, { status: 500 }); }
      } else if (!path) {
        mkdirSync(join(dir, "repo"), { recursive: true });
      }
      writeFileSync(cfgFile, JSON.stringify({ name, ...(path ? { path: pathResolve(String(path)) } : {}), ...(repo ? { repo: { remote: repo, mainBranch: baseBranch ?? "main" } } : {}), ...(!path && baseBranch ? { worktreeBaseBranch: baseBranch } : {}) }, null, 2) + "\n");
      currentWorkspace = name;
      writeFileSync(WS_CURRENT_FILE, name + "\n");
      reloadSessions();
      return Response.json({ ok: true, current: currentWorkspace });
    },
    "POST /advance": async (req) => {
      const { id, to, confirm } = await req.json();
      try { return Response.json(await advance(id, to, confirm)); }
      catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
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
          activeSeqOf.set(key, next);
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
          activeSeqOf.set(key, next);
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
    "POST /stop": async (req) => {
      const { id, role } = await req.json();
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      const session = sessions.get(key);
      if (!session) return Response.json({ error: "无活跃会话" }, { status: 404 });
      watchStop(key);
      if (!session.agent.state.isStreaming) return Response.json({ ok: true, stopped: false });
      // ponytail: abort 等 idle 可能永等（provider 连接挂死不回包也不断开）——5s 竞速，超时强杀会话兜底
      const aborted = Promise.race([
        session.abort().then(() => true),
        new Promise<false>((r) => setTimeout(() => r(false), 5_000)),
      ]).then((ok) => { if (!ok) disposeSession(key); return ok; });
      await aborted;
      return Response.json({ ok: true, stopped: true });
    },
    "GET /schedule": () => Response.json(loadSched()),
    "POST /schedule": async (req) => {
      const { name, cron, role, prompt, enabled = true, title, assignee, planStart, planEnd, status } = await req.json();
      if (!ROLES[role]) return Response.json({ error: `未知角色 ${role}` }, { status: 400 });
      if (cron.trim().split(/\s+/).length !== 5) return Response.json({ error: "cron 需 5 字段" }, { status: 400 });
      const tasks = loadSched();
      tasks[name] = { name, cron, role, prompt, enabled, title: title?.trim() || undefined, assignee: assignee?.trim() || undefined, planStart: planStart || undefined, planEnd: planEnd || undefined, status: status || undefined, ...(tasks[name]?.lastRun ? { lastRun: tasks[name].lastRun } : {}) };
      saveSched(tasks);
      return Response.json(tasks[name]);
    },
    "POST /schedule/toggle": async (req) => {
      const { name, enabled } = await req.json();
      const tasks = loadSched();
      if (!tasks[name]) return Response.json({ error: `未知任务 ${name}` }, { status: 404 });
      tasks[name].enabled = enabled; saveSched(tasks);
      return Response.json(tasks[name]);
    },
    "DELETE /schedule": async (req) => {
      const { name } = await req.json();
      const tasks = loadSched();
      if (!tasks[name]) return Response.json({ error: `未知任务 ${name}` }, { status: 404 });
      delete tasks[name]; saveSched(tasks);
      return Response.json({ ok: true });
    },
    "POST /schedule/run": async (req) => {
      const { name } = await req.json();
      try { return Response.json(await runTask(name)); }
      catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "GET /mcp": () => Response.json(listMcp(workspaceFile()).map((x) => ({ ...x, envReady: !x.env || Boolean(process.env[x.env]) }))),
    "POST /mcp/toggle": async (req) => {
      try {
        const { name, enabled } = await req.json();
        const connector = toggleMcp(workspaceFile(), name, enabled);
        return Response.json({ connector, reloadedSessions: reloadSessions() });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /mcp/test": async (req) => {
      const { name } = await req.json();
      const connector = listMcp(workspaceFile()).find((x) => x.name === name);
      return connector ? Response.json(await testMcp(connector)) : Response.json({ error: `未知 MCP ${name}` }, { status: 404 });
    },
    "POST /mcp/reload": () => Response.json({ reloadedSessions: reloadSessions() }),
    "GET /skills": () => Response.json(loadSkillsList()),
    "POST /skills/toggle": async (req) => {
      try {
        const { name, enabled } = await req.json();
        const all = loadSkillsList().map((x: any) => x.name);
        if (!all.includes(name)) return Response.json({ error: `未知技能 ${name}` }, { status: 404 });
        const cur = new Set(readWorkspaceSkills().disabled);
        enabled ? cur.delete(name) : cur.add(name);
        writeWorkspaceSkills(workspaceFile(), [...cur]);
        const n = reloadSessions();
        return Response.json({ name, enabled, reloadedSessions: n });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "GET /models": () => {
      const store = loadStore(MODELS_FILE);
      return Response.json(Object.entries(store).filter(([n]) => n !== "schemaVersion").map(([provider, v]: any) => ({
        provider,
        models: (v.models ?? []).map((m: any) => ({ id: m.id, name: m.name ?? m.id, reasoning: Boolean(m.reasoning), levels: levelsFor(store, provider, m.id), contextWindow: m.contextWindow, maxTokens: m.maxTokens })),
      })));
    },
    "GET /providers": () => Response.json(listProviders()),
    // pi 默认模型真源 = ~/.pi/agent/settings.json（Hermes config.yaml model.default 同形态）
    "GET /settings": () => {
      const s = existsSync(join(AGENT_DIR, "settings.json")) ? JSON.parse(readFileSync(join(AGENT_DIR, "settings.json"), "utf8")) : {};
      return Response.json({ defaultProvider: s.defaultProvider ?? "", defaultModel: s.defaultModel ?? "", defaultThinkingLevel: s.defaultThinkingLevel ?? "high" });
    },
    "POST /settings": async (req) => {
      try {
        const { defaultProvider, defaultModel, defaultThinkingLevel } = await req.json();
        const file = join(AGENT_DIR, "settings.json");
        const s = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
        if (defaultProvider) s.defaultProvider = defaultProvider;
        if (defaultModel) s.defaultModel = defaultModel;
        if (defaultThinkingLevel) s.defaultThinkingLevel = defaultThinkingLevel;
        writeFileSync(file, JSON.stringify(s, null, 2));
        reloadSessions();
        return Response.json({ ok: true, defaultProvider: s.defaultProvider, defaultModel: s.defaultModel });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /providers/discover": async (req) => {
      try {
        const { baseUrl, apiKey, api = "openai-completions" } = await req.json();
        if (!baseUrl || !apiKey) return Response.json({ error: "Base URL 和 API Key 必填" }, { status: 400 });
        const result = await discoverProviderModels(baseUrl, apiKey, api);
        const models = toStoredModels("preview", result.baseUrl, result.models, api).map((m) => m.id);
        return Response.json({ ok: true, endpoint: result.endpoint, baseUrl: result.baseUrl, count: models.length, models });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /providers": async (req) => {
      try {
        const { name, apiKey, baseUrl, api = "openai-completions", models = [] } = await req.json();
        if (!name) return Response.json({ error: "供应商名称必填" }, { status: 400 });
        const existing = listProviders().find((x) => x.name === name);
        if (!existing && !apiKey) return Response.json({ error: "新供应商 API Key 必填" }, { status: 400 });
        if (!existing && (!baseUrl || !models.length)) return Response.json({ error: "添加供应商前，请至少添加一个模型" }, { status: 400 });
        if (apiKey) saveProviderKey(name, apiKey);
        if (baseUrl && models.length) {
          const ids = models.map((m: any) => typeof m === "string" ? m : m.id).filter(Boolean);
          // contextWindow/maxTokens 按模型携带（{id, contextWindow, maxTokens} 或旧式纯 id）
          const overrides: Record<string, { contextWindow?: number; maxTokens?: number }> = {};
          for (const m of models) if (typeof m === "object" && m.id) overrides[m.id] = { contextWindow: m.contextWindow, maxTokens: m.maxTokens };
          const stored = toStoredModels(name, baseUrl, ids, api, overrides).map((m) => ({ ...m, ...normalizeContext(m) }));
          if (!stored.length) return Response.json({ error: "没有可用的文本对话模型" }, { status: 400 });
          const store = loadStore(MODELS_FILE);
          store[name] = { ...(store[name] ?? {}), models: stored, checkedAt: Date.now() };
          writeFileSync(MODELS_FILE, JSON.stringify(store, null, 2));
          writeCustomProviderConfig(name, baseUrl, stored, api);
        }
        reloadSessions();
        return Response.json({ ok: true });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /providers/models": async (req) => {
      try {
        const { name } = await req.json();
        const result = await refreshProviderModels(name);
        return Response.json({ ok: true, count: result.models.length, ...result });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /providers/test": async (req) => {
      const { name } = await req.json();
      const p = listProviders().find((x) => x.name === name);
      if (!p) return Response.json({ error: `未知供应商 ${name}` }, { status: 404 });
      if (!p.hasKey || !p.baseUrl) return Response.json({ ok: false, message: !p.hasKey ? "未配置密钥" : "无 baseUrl" });
      const auth = JSON.parse(readFileSync(AUTH_FILE, "utf8"));
      const t0 = Date.now();
      try {
        const baseUrl = p.baseUrl.replace(/\/$/, "");
        const model = p.models[0]?.id ?? "custom";
        const endpoint = p.api === "anthropic-messages" ? `${baseUrl}/messages` : p.api === "openai-responses" ? `${baseUrl}/responses` : `${baseUrl}/chat/completions`;
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (p.api === "anthropic-messages") { headers["x-api-key"] = auth[name].key; headers["anthropic-version"] = "2023-06-01"; }
        else headers.authorization = `Bearer ${auth[name].key}`;
        const body = p.api === "anthropic-messages"
          ? { model, messages: [{ role: "user", content: "hi" }], max_tokens: 1 }
          : p.api === "openai-responses"
            ? { model, input: "hi", max_output_tokens: 1 }
            : { model, messages: [{ role: "user", content: "hi" }], max_tokens: 1 };
        const r = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
        const contentType = r.headers.get("content-type") ?? "";
        const validJson = contentType.includes("json");
        return Response.json({ ok: r.ok && validJson, message: validJson ? `HTTP ${r.status} (${Date.now() - t0}ms)` : `HTTP ${r.status} 但返回 ${contentType || "非 JSON"}，请检查 baseUrl` });
      } catch (e: any) { return Response.json({ ok: false, message: e.message }); }
    },
"GET /memory/config": () => {
      const p = readMemoryProject(workspaceFile());
      const url = readMemoryGlobal(MEMORY_GLOBAL_FILE).url;
      const mc = memCfgCurrent();
      return Response.json({ url, enabled: p.enabled, scope: p.scope, resolvedScope: mc?.scope ?? "", active: Boolean(mc) });
    },
"PUT /memory/global": async (req) => {
      const { url } = await req.json();
      if (typeof url !== "string") return Response.json({ error: "url 必填（空串=清除）" }, { status: 400 });
      writeMemoryGlobal(MEMORY_GLOBAL_FILE, url.trim());
      return Response.json({ ok: true, active: Boolean(memCfgCurrent()) });
    },
"PUT /memory/project": async (req) => {
      try {
        const { enabled, scope } = await req.json();
        if (typeof enabled !== "boolean") return Response.json({ error: "enabled 必须为布尔" }, { status: 400 });
        writeMemoryProject(workspaceFile(), { enabled, scope: typeof scope === "string" ? scope.trim() : "" });
        return Response.json({ ok: true, active: Boolean(memCfgCurrent()), reloadedSessions: reloadSessions() });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
"GET /memory/list": async () => {
      const mc = memCfgCurrent();
      if (!mc) return Response.json({ error: "记忆未启用（检查 mem0 地址与项目开关）" }, { status: 400 });
      try { return Response.json({ scope: mc.scope, items: await memList(mc) }); }
      catch (e: any) { return Response.json({ error: `mem0 不可达：${e.message}` }, { status: 502 }); }
    },
"POST /memory/add": async (req) => {
      const mc = memCfgCurrent();
      if (!mc) return Response.json({ error: "记忆未启用" }, { status: 400 });
      try {
        const { text } = await req.json();
        if (typeof text !== "string" || !text.trim()) return Response.json({ error: "text 必填" }, { status: 400 });
        await memAdd(mc, text.trim(), "");
        return Response.json({ ok: true });
      } catch (e: any) { return Response.json({ error: `写入失败：${e.message}` }, { status: 502 }); }
    },
"DELETE /memory/item": async (req) => {
      const mc = memCfgCurrent();
      if (!mc) return Response.json({ error: "记忆未启用" }, { status: 400 });
      const id = new URL(req.url).searchParams.get("id");
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      try { await memDelete(mc, id); return Response.json({ ok: true }); }
      catch (e: any) { return Response.json({ error: `删除失败：${e.message}` }, { status: 502 }); }
    },
"GET /knowledge/index": () => {
      const file = join(WF_ROOT, "projects", currentWorkspace, "knowledge", "_index.md");
      if (!existsSync(file)) return Response.json({ scope: currentWorkspace, raw: "" });
      // ponytail: 直接返回原文 + 前端按 ### / - 行渲染，不建结构化模型
      return Response.json({ scope: currentWorkspace, raw: readFileSync(file, "utf8") });
    },

"GET /knowledge/files": (req) => {
      const dir = new URL(req.url).searchParams.get("dir") ?? "";
      const full = pathResolve(knowledgeRepoBase(), dir);
      // ponytail: 路径必须落在 repo 内，防目录穿越
      if (!full.startsWith(pathResolve(knowledgeRepoBase()))) return Response.json({ error: "路径越界" }, { status: 400 });
      if (!existsSync(full)) return Response.json({ files: [] });
      const files = readdirSync(full, { withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith(".md")).map((d) => d.name);
      return Response.json({ dir, files });
    },
"GET /knowledge/file": (req) => {
      const p = new URL(req.url).searchParams.get("path") ?? "";
      const full = pathResolve(knowledgeRepoBase(), p);
      if (!full.startsWith(pathResolve(knowledgeRepoBase())) || !full.endsWith(".md")) return Response.json({ error: "路径越界" }, { status: 400 });
      try { return Response.json({ path: p, content: readFileSync(full, "utf8").slice(0, 50_000) }); }
      catch { return Response.json({ error: "文件不可读" }, { status: 404 }); }
    },
    "GET /workspaces": () => Response.json({ current: currentWorkspace, list: listWorkspaces() }),
    "POST /workspaces/select": async (req) => {
      const { name } = await req.json();
      if (!existsSync(join(WF_ROOT, "projects", name)) && !existsSync(join(WF_ROOT, "agents", name))) return Response.json({ error: `未知工作区 ${name}` }, { status: 404 });
      currentWorkspace = name;
      writeFileSync(WS_CURRENT_FILE, name + "\n");
      reloadSessions();
      return Response.json({ current: currentWorkspace });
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
