// kernel.ts — 团队 pi-agent：工单状态机 × 角色门控 × 会话钉 worktree
// 设计文档: docs/DESIGN.md。分层：kernel(本文件) ← pi-workflows(workflow/roles.json, MR 评审) ← pi SDK(引擎)
// HTTP+SSE 起步；无 GUI/无 DAG/无鉴权(本机)。
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, renameSync, realpathSync, symlinkSync } from "node:fs";
import { join, resolve as pathResolve } from "node:path";
import { homedir } from "node:os";
import { listMcp, toggleMcp, resolvePath, type McpConnector } from "./mcp-config";
import { contentType, uiFile } from "./static-ui";
import { commandAllowed, createSafeBash } from "./security";
import { levelsFor, splitModelRef, loadStore } from "./models";
import { modelEndpoints, parseModelList, toStoredModels, normalizeContext, type ProviderApi } from "./provider-models";

const WF_ROOT = process.env.PI_WORKFLOWS_ROOT ?? join(homedir(), ".pi/workspaces/pi-workflows");
const STATE_FILE = join(WF_ROOT, "state.json");
const ARTIFACT_DIR = join(WF_ROOT, "artifacts");
const PORT = Number(process.env.TEAM_PI_PORT ?? 9800);
const UI_ROOT = join(import.meta.dir, "../dist/ui");
const AGENT_DIR = join(homedir(), ".pi/agent");

// .env 仅支持 KEY=VALUE（当前团队模板正是此格式）；需要引号/展开时再换 dotenv
// 凭据放仓库外一层（~/.pi/workspaces/.env）；仓库根旧位置仍读，兼容已部署机器
const envFile = [join(WF_ROOT, ".env"), join(WF_ROOT, "..", ".env")].find((x) => existsSync(x)) ?? join(WF_ROOT, "..", ".env");
if (existsSync(envFile)) for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
  const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
}

const projectConfigFile = (project: string) => join(WF_ROOT, "projects", project, "workspace.json");
const workspaceConfigFile = (name: string) => {
  const project = join(WF_ROOT, "projects", name, "workspace.json");
  return existsSync(project) ? project : join(WF_ROOT, "agents", name, "workspace.json");
};

// ---------- 配置（pi-workflows 仓库，MR 评审后生效）----------
type Stage = "picked" | "confirmed" | "developing" | "done" | "cased" | "deployed";
interface StageCfg { role?: string; auto?: boolean; gate?: "human" | "review-pass" }
interface RoleCfg {
  displayName: string; tools: string[]; cwd: "$repo" | "$worktree";
  readOnly: boolean; model: string; systemPrompt: string;
  bashAllowlist?: string[]; bashDenylist?: string[];
}
const WORKFLOW: Record<Stage, StageCfg> = JSON.parse(readFileSync(join(WF_ROOT, "workflow.json"), "utf8"));
const ROLES: Record<string, RoleCfg> = JSON.parse(readFileSync(join(WF_ROOT, "roles.json"), "utf8"));

// ponytail: NEXT 正向流转；PREV 反向回退（部署后不可退，review-pass 弹回除外）
const NEXT: Record<Stage, Stage[]> = {
  picked: ["confirmed"], confirmed: ["developing"], developing: ["done"],
  done: ["cased", "developing"], cased: ["deployed"], deployed: [],
};
const PREV: Record<Stage, Stage[]> = {
  confirmed: ["picked"], developing: ["confirmed"], done: ["developing"],
  cased: ["done"], deployed: ["cased"], picked: [],
};

// ---------- 会话历史（落盘，kernel 重启不丢）----------
// ponytail: 文件结构 {title?, msgs}；旧文件是纯数组，读取时兼容
interface HistMsg { at: string; role: string; who: string; text: string; image?: string }
interface HistFile { title?: string; sessionFile?: string; msgs: HistMsg[] }
const HIST_DIR = join(WF_ROOT, "history");
const PI_SESSION_DIR = join(HIST_DIR, "sessions");
const readHistFile = (file: string): HistFile => {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  return Array.isArray(raw) ? { msgs: raw } : raw; // 旧版纯数组 → 无 title
};

function histFile(key: string, seq = 1) {
  const [ticket, roleName] = key.split(":");
  const safe = ticket.replace(/[^a-zA-Z0-9_-]/g, "_");
  // ponytail: seq=1 读旧版无后缀文件，兼容已有数据；写始终带后缀
  if (seq === 1) {
    const legacy = join(HIST_DIR, `${safe}__${roleName}.json`);
    if (existsSync(legacy)) return legacy;
  }
  return join(HIST_DIR, `${safe}__${roleName}__${seq}.json`);
}
// 当前活跃会话序号（每 工单:角色 一条时间线，可开多条）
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

const loadState = (): State =>
  existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : { tickets: {} };
const saveState = (s: State) => writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
const upsert = (id: string): Ticket => {
  const s = loadState();
  if (!s.tickets[id]) { s.tickets[id] = { id, stage: "picked", updatedAt: new Date().toISOString() }; saveState(s); }
  return s.tickets[id];
};

export function pinWorktree(id: string, worktree: string, project?: string): Ticket {
  const s = loadState();
  const t = s.tickets[id] ?? { id, stage: "picked" as Stage, updatedAt: "" };
  t.worktree = pathResolve(worktree); if (project) t.project = project;
  t.updatedAt = new Date().toISOString();
  s.tickets[id] = t; saveState(s);
  return t;
}

// 工单属性直改（sprint 等元数据；不碰 stage——状态机唯一入口是 advance）
export function setTicketMeta(id: string, patch: { sprint?: string; alias?: string }): Ticket {
  const s = loadState();
  const t = s.tickets[id] ?? { id, stage: "picked" as Stage, updatedAt: "" };
  if (patch.sprint !== undefined) t.sprint = patch.sprint || undefined;
  if (patch.alias !== undefined) t.alias = patch.alias || undefined;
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

function resolveCwd(role: RoleCfg, t: Ticket): string {
  if (role.cwd === "$worktree") {
    if (!t.worktree) throw new Error(`工单 ${t.id} 未钉 worktree，写角色拒绝召唤（POST /pin 先钉）`);
    // 并行保护：写角色不允许钉在共享 repo 根（多工单互踩）——必须先 POST /worktree 建独立工作区
    if (!role.readOnly && pathResolve(t.worktree) === pathResolve(join(WF_ROOT, "projects", t.project ?? currentWorkspace, "repo"))) {
      throw new Error(`并行保护：工单 ${t.id} 的 worktree 是共享 repo 根。请先 POST /worktree {"id":"${t.id}"} 创建独立工作区`);
    }
    return t.worktree;
  }
  // $repo = worktree 所在 repo 根；没钉的用当前项目 repo 兜底
  return t.worktree ? join(t.worktree, "..") : join(WF_ROOT, "projects", t.project ?? currentWorkspace, "repo");
}

// ---------- 全局并发闸 ----------
// ponytail: per-provider 池（默认 2，AGENT_MAX_CONCURRENT 统一设）；撞 429 把 env 调小即可，按模型再拆等真痛了再说
const MAX_CONCURRENT = Number(process.env.AGENT_MAX_CONCURRENT ?? 2);

// ---------- 会话内 pending 消息队列（Hermes 消息队列卡片的内核侧）----------
// busy 时插话入队，idle 后按序发出；UI 通过 /queue 查看/上移/删除
interface QueuedMsg { id: string; text: string; image?: string }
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
const agentWaiters: { provider: string; run: () => void }[] = [];
const withAgentSlot = <T,>(provider: string, fn: () => Promise<T>): Promise<T> => new Promise((res) => {
  const run = () => { providerInFlight.set(provider, (providerInFlight.get(provider) ?? 0) + 1); fn().then(res, res).finally(() => {
    providerInFlight.set(provider, providerInFlight.get(provider)! - 1);
    const next = agentWaiters.findIndex((w) => (providerInFlight.get(w.provider) ?? 0) < MAX_CONCURRENT);
    if (next >= 0) agentWaiters.splice(next, 1)[0].run();
  }); };
  if ((providerInFlight.get(provider) ?? 0) < MAX_CONCURRENT) run(); else agentWaiters.push({ provider, run });
});
const busyList = (): string[] => [...busyTickets, ...[...sessions].filter(([, s]) => s.agent.state.isStreaming).map(([key]) => key.split(":")[0])];

async function runRole(ticketId: string, roleName: string, opts?: { thinking?: string; model?: string }): Promise<{ reply: string; verdict?: "PASS" | "FAIL" }> {
  const role = ROLES[roleName];
  if (!role) throw new Error(`未知角色 ${roleName}（roles.json）`);
  const t = upsert(ticketId);

  // 阶段门控：写角色只在 workflow 绑定阶段可召唤；只读角色全阶段可用
  const boundStage = (Object.keys(WORKFLOW) as Stage[]).find((st) => WORKFLOW[st].role === roleName);
  if (!role.readOnly && boundStage && t.stage !== boundStage) {
    throw new Error(`角色 ${roleName} 绑定阶段 ${boundStage}，当前 ${t.stage}，拒绝召唤（工单 ${t.id}）`);
  }

  const cwd = resolveCwd(role, t);
  const key = `${ticketId}:${roleName}`;
  let session = sessions.get(key);
  // 角色默认模型也必须生效；UI model/thinking 只做会话级覆盖，不写回团队规范
  const store = loadStore(MODELS_FILE);
  const [roleModelId, roleThinking] = role.model.split(":");
  const roleProvider = Object.entries(store).find(([, v]: any) => (v.models ?? []).some((m: any) => m.id === roleModelId))?.[0] ?? "zai";
  const desiredRef = opts?.model ?? `${roleProvider}/${roleModelId}`;
  const [mProvider = roleProvider, mId] = splitModelRef(desiredRef);
  const levels = levelsFor(store, mProvider, mId);
  const desiredThinking = opts?.thinking ?? roleThinking ?? "high";
  if (!levels.includes(desiredThinking)) throw new Error(`模型 ${desiredRef} 不支持思考档位 ${desiredThinking}，可选: ${levels.join("/")}`);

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
    const enabledSkills = loadSkillsList(workspaceName).filter((x) => x.enabled).map((x) => x.path);
    const settingsManager = SettingsManager.create(cwd, AGENT_DIR);
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: AGENT_DIR, settingsManager,
      noExtensions: true,
      additionalExtensionPaths: enabledExtensions,
      additionalSkillPaths: enabledSkills,
    });
    await resourceLoader.reload();
    const constrainedBash = role.tools.includes("bash");
    const activeTools = role.tools.map((x) => x === "bash" ? "safe_bash" : x);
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
      customTools: constrainedBash ? [createSafeBash(cwd, role)] : undefined,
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
    s.subscribe((e: any) => {
      if (e?.type === "message_end" && e.message?.role === "assistant") {
        const c = e.message.content;
        const text = Array.isArray(c) ? c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n") : String(c ?? "");
        if (text) { lastReplyOf.set(key, text); appendHist(key, "assistant", text); }
        if (e.message.errorMessage) {
          lastErrorOf.set(key, e.message.errorMessage);
          emit({ key, type: "error", message: e.message.errorMessage });
        } else lastErrorOf.delete(key);
      }
      // SSE：工具调用/思考/增量实时推给 UI（对齐 Hermes 事件流）
      if (e?.type === "message_start" && e.message?.role === "assistant") emit({ key, type: "model", source: "response", provider: e.message.provider, model: e.message.model });
      // pi 引擎 auto-retry（429/5xx 指数退避，settings.retry 控制）透传给 UI，不再静默黑盒
      else if (e?.type === "auto_retry_start") emit({ key, type: "retry", attempt: e.attempt, maxAttempts: e.maxAttempts, delayMs: e.delayMs, message: e.errorMessage });
      else if (e?.type === "auto_retry_end") emit({ key, type: "retry_end" });
      else if (e?.type === "tool_execution_start") emit({ key, type: "tool", name: e.toolName, args: e.args });
      else if (e?.type === "message_update") {
        const ev = e.assistantMessageEvent;
        if (ev?.type === "thinking_delta" && ev.delta) emit({ key, type: "thinking", text: String(ev.delta).slice(0, 300) });
        else if (ev?.type === "text_delta" && ev.delta) emit({ key, type: "delta", text: String(ev.delta).slice(0, 200) });
      }
      else if (e?.type === "agent_end" || e?.type === "agent_settled") emit({ key, type: "done" });
    });
    // 角色边界写进首条消息（prompt 层；工具白名单是进程级，双层）。
    // 原生 SessionManager 已恢复上下文时不重复发系统提示
    if (!hadContext) await withAgentSlot(mProvider, () => session!.prompt(`${role.systemPrompt}\n\ncwd=${cwd}（钉定，勿越界）。\nbash 约束：${JSON.stringify(role.bashAllowlist ?? role.bashDenylist ?? "无")}。每次 bash 前自检是否命中约束，不命中就换 read 工具。`));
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
    if (cfg.gate === "review-pass" && artifact.verdict === "FAIL") {
      return { ...t, artifact }; // 弹回 developing：调用方看 verdict 自行 advance(developing)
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
  for (const s of sessions.values()) s.dispose();
  sessions.clear(); lastReplyOf.clear(); lastErrorOf.clear();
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
  const roots = [join(WF_ROOT, "_shared", "skills")];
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
interface SchedTask { name: string; cron: string; role: string; prompt: string; enabled: boolean; lastRun?: { at: string; reply: string; ok: boolean }; history?: { at: string; ok: boolean; reply: string }[] }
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
  await session.prompt(task.prompt);
  await session.waitForIdle();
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
if (import.meta.main) {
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
      const out: any[] = [];
      for (const f of readdirSync(HIST_DIR).filter((f) => f.endsWith(".json"))) {
        const stem = f.slice(0, -5);
        const seqMatch = /__(\d+)$/.exec(stem);
        const seq = seqMatch ? Number(seqMatch[1]) : 1;
        const base = seqMatch ? stem.slice(0, seqMatch.index) : stem;
        const [id, roleName] = base.split("__");
        if (!roleName) continue;
        let hf: HistFile;
        try { hf = readHistFile(join(HIST_DIR, f)); } catch { continue; }
        const msgs = hf.msgs ?? [];
        const last = msgs[msgs.length - 1];
        const updatedAt = last?.at ?? statSync(join(HIST_DIR, f)).mtime.toISOString();
        out.push({ id, role: roleName, seq, title: hf.title, count: msgs.length, updatedAt: String(updatedAt), preview: String(last?.text ?? "").slice(0, 60) ?? "新对话" });
      }
      out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return Response.json(out);
    },
    "POST /conversations/new": async (req) => {
      const { id, role } = await req.json();
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const key = `${id}:${role}`;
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
        sessions.get(key)?.dispose(); sessions.delete(key);
        lastReplyOf.delete(key); lastErrorOf.delete(key);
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
      // 不传 worktree 时：项目配置的 path（本机已有目录）→ 项目 repo，逐级兜底——建单只需填工单号
      const pname = project ?? currentWorkspace;
      let cfgPath: string | undefined;
      try { cfgPath = JSON.parse(readFileSync(projectConfigFile(pname), "utf8"))?.path; } catch {}
      const wt = worktree || cfgPath || join(WF_ROOT, "projects", pname, "repo");
      if (!existsSync(pathResolve(wt))) return Response.json({ error: `worktree 路径不存在：${wt}` }, { status: 400 });
      const pinned = pinWorktree(id, wt, project);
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
      const branch = `feature/wip_${id}`;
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
      const r = hasBranch ? git(["worktree", "add", wtDir, branch]) : git(["worktree", "add", "-b", branch, wtDir]);
      if (!existsSync(wtDir)) return Response.json({ error: `worktree 创建失败: ${r.slice(0, 200)}` }, { status: 500 });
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
      const { id, sprint, alias } = await req.json();
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      return Response.json(setTicketMeta(id, { sprint, alias }));
    },
    // 云效写闸门：agent 起草 → 人 confirm（签发一次性 5min 写令牌）→ 扩展放行 create/update
    "GET /yunxiao/draft": () => Response.json(process.env.YUNXIAO_WRITE_DRAFT ? JSON.parse(process.env.YUNXIAO_WRITE_DRAFT) : null),
    "POST /yunxiao/confirm": async (req) => {
      const { ok } = await req.json().catch(() => ({ ok: false }));
      const draft = process.env.YUNXIAO_WRITE_DRAFT;
      delete process.env.YUNXIAO_WRITE_DRAFT;
      if (!ok || !draft) return Response.json({ issued: false });
      process.env.YUNXIAO_WRITE_TOKEN = `w-${Date.now()}`;
      setTimeout(() => { delete process.env.YUNXIAO_WRITE_TOKEN; }, 5 * 60_000);
      return Response.json({ issued: true, expiresInSec: 300 });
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
      const root = pathResolve(new URL(req.url).searchParams.get("root") || join(homedir(), "workspace"));
      if (!existsSync(root)) return Response.json({ error: `目录不存在：${root}` }, { status: 400 });
      const parent = pathResolve(root, "..");
      let dirs: { name: string; git: boolean }[] = [];
      try { for (const d of readdirSync(root, { withFileTypes: true })) if (d.isDirectory() && !d.name.startsWith(".")) dirs.push({ name: d.name, git: existsSync(join(root, d.name, ".git")) }); } catch {}
      // ponytail: 截断 300 条；真要浏览巨型目录再说
      dirs.sort((a, b) => Number(b.git) - Number(a.git) || a.name.localeCompare(b.name));
      return Response.json({ root, parent, dirs: dirs.slice(0, 300) });
    },
    "POST /projects/create": async (req) => {
      const { name, repo, path } = await req.json();
      if (!name || !/^[a-zA-Z0-9][\w.-]*$/.test(name)) return Response.json({ error: "项目名必填，且只能含字母数字 . - _" }, { status: 400 });
      if (path && !existsSync(pathResolve(String(path)))) return Response.json({ error: `路径不存在：${path}` }, { status: 400 });
      const dir = join(WF_ROOT, "projects", name);
      mkdirSync(dir, { recursive: true });
      if (!path) mkdirSync(join(dir, "repo"), { recursive: true });
      const cfgFile = join(dir, "workspace.json");
      if (existsSync(cfgFile)) return Response.json({ error: `项目 ${name} 已存在` }, { status: 409 });
      writeFileSync(cfgFile, JSON.stringify({ name, ...(path ? { path: pathResolve(String(path)) } : {}), ...(repo ? { repo: { remote: repo } } : {}) }, null, 2) + "\n");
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
        const { id, message, role, thinking, model, image } = await req.json();
        const t = upsert(id);
        const roleName = role ?? WORKFLOW[t.stage]?.role;
        if (!roleName) return Response.json({ error: `阶段 ${t.stage} 无绑定角色，显式传 role` }, { status: 400 });
        // 超长输入前置校验：避免 GLM 400（内容超上下文）转成难懂的 502
        if (message.length > 200_000) return Response.json({ error: `消息过长（${message.length} 字符）。请精简后分批发送，或存为文件让 agent 用 read 读取。` }, { status: 400 });
        await runRole(id, roleName, (thinking || model) ? { thinking, model } : undefined); // 建立/复用会话 + 门控校验
        const key = `${id}:${roleName}`;
        const session = sessions.get(key)!;
        // 对话页直招 developer/reviewer 时，首条消息前注入前序产物摘要——对话和阶段执行拿同样的上下文
        const priorArts = Object.entries(t.artifacts ?? {}).filter(([, a]) => Boolean(a));
        if (!session.agent.state.isStreaming && !sessionPromptedInjected.has(`${key}#${curSeq(key)}`) && !loadHist(key, curSeq(key)).some((m) => m.who === "system" && m.text.includes("已注入"))) {
          sessionPromptedInjected.add(`${key}#${curSeq(key)}`);
          // 工单身份必带（agent 由此知道去云效看哪个需求）；有产物再附产物全文
          const ident = `当前工单：${id}。本会话历史中出现的其他工单号与本任务无关，一切以 ${id} 为准（云效 workItemId 用 yunxiao_call/search_workitems 按编号查询）。`;
          const summary = priorArts.map(([st, a]: [string, any]) => `【${st}${a.verdict ? ` verdict=${a.verdict}` : ""}】${(a.reply ?? "").slice(0, 8000)}`).join("\n\n");
          // 设计文档物理路径（worktree docs/）——摘要之外给 read 入口，超长设计自己读全文
          const designHint = t.worktree ? `设计文档（如需全文）：在当前工作目录 find docs/ 找文件名含 ${id} 的设计文档并 read。` : "";
          const body = priorArts.length
            ? `以下是本工单的前序产物摘要（含需求设计/审查结论），作为后续工作的上下文：\n\n${summary}\n\n${designHint}\n${ident}\n\n收到即可，等待用户指令。`
            : `${ident} 这是新工单，暂无前序产物——用户指令会指向具体任务，涉及需求内容时先查云效。\n\n收到即可，等待用户指令。`;
          appendHist(key, "system", priorArts.length ? `📎 已注入前序产物：${priorArts.map(([st]) => st).join("、")} + 工单身份（作为本会话上下文）` : `📎 已注入工单身份：${id}（作为本会话上下文）`);
          await withAgentSlot(session.agent.state.model.provider, () => session.prompt(body));
        }
        // Hermes 同款：运行中插话 → 进 kernel 队列（卡片可视化，可删/上移），idle 后按序发出
        // /clear 特殊处理：立即清上下文+瘦 JSON（不排队）
        if (message.trim() === "/clear") {
          const next = curSeq(key) + 1;
          activeSeqOf.set(key, next);
          writeHist(key, next, { msgs: [] });
          session.dispose(); sessions.delete(key); lastReplyOf.delete(key); lastErrorOf.delete(key);
          return Response.json({ reply: "", cleared: true, seq: next });
        }
        if (session.agent.state.isStreaming) {
          const q = pendingQueue(key);
          q.push({ id: `q${Date.now()}${Math.random().toString(36).slice(2, 6)}`, text: message, image });
          drainQueue(key, session); // 挂后台：idle 后自动按序发
          return Response.json({ reply: "", queued: true, queue: q.map((x) => ({ id: x.id, text: x.text.slice(0, 60) })) });
        }
        // /clear：清 pi 会话上下文 + kernel 瘦 JSON（Hermes 同款语义）
        if (message.trim() === "/clear") {
          const next = curSeq(key) + 1;
          activeSeqOf.set(key, next);
          writeHist(key, next, { msgs: [] });
          session.dispose(); sessions.delete(key); lastReplyOf.delete(key); lastErrorOf.delete(key);
          return Response.json({ reply: "", cleared: true, seq: next });
        }
        appendHist(key, "user", message, image);
        const images = image ? [{ type: "image" as const, data: image.replace(/^data:\w+\/\w+;base64,/, ""), mimeType: image.startsWith("data:image/png") ? "image/png" : "image/jpeg" }] : undefined;
        // 异步执行：/prompt 立即返回，客户端通过 SSE 和 /history 轮询获取生成过程与结果
        // （同步等待会在 Bun idleTimeout 255s 时掐断连接——"对话莫名中断"的根因）
        withAgentSlot(session.agent.state.model.provider, () =>
          session.prompt(message, images ? { images } : undefined).catch((e: any) => {
            lastErrorOf.set(key, e.message ?? "prompt failed");
          })
        ).then(async () => { try { await session.waitForIdle(); } catch {} });
        return Response.json({ reply: "", async: true });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /stop": async (req) => {
      const { id, role } = await req.json();
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const session = sessions.get(`${id}:${role}`);
      if (!session) return Response.json({ error: "无活跃会话" }, { status: 404 });
      if (!session.agent.state.isStreaming) return Response.json({ ok: true, stopped: false });
      await session.abort(); // pi SDK：中断当前生成并等 idle
      return Response.json({ ok: true, stopped: true });
    },
    "GET /schedule": () => Response.json(loadSched()),
    "POST /schedule": async (req) => {
      const { name, cron, role, prompt, enabled = true } = await req.json();
      if (!ROLES[role]) return Response.json({ error: `未知角色 ${role}` }, { status: 400 });
      if (cron.trim().split(/\s+/).length !== 5) return Response.json({ error: "cron 需 5 字段" }, { status: 400 });
      const tasks = loadSched();
      tasks[name] = { name, cron, role, prompt, enabled, ...(tasks[name]?.lastRun ? { lastRun: tasks[name].lastRun } : {}) };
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

  Bun.serve({
    port: PORT,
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
  console.log(`team-pi-agent kernel → http://localhost:${PORT}`);
  currentWorkspace = initialWorkspace();
  startScheduler();
}
