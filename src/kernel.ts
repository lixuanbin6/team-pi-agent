// kernel.ts — 团队 pi-agent：工单状态机 × 角色门控 × 会话钉 worktree
// 设计文档: docs/DESIGN.md。分层：kernel(本文件) ← pi-workflows(workflow/roles.json, MR 评审) ← pi SDK(引擎)
// ponytail: HTTP+SSE 起步；无 GUI/无 DAG/无鉴权(本机)。
import { createAgentSession, DefaultResourceLoader, SettingsManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve as pathResolve } from "node:path";
import { homedir } from "node:os";
import { listMcp, toggleMcp, resolvePath, type McpConnector } from "./mcp-config";
import { contentType, uiFile } from "./static-ui";
import { commandAllowed, createSafeBash } from "./security";

const WF_ROOT = process.env.PI_WORKFLOWS_ROOT ?? join(homedir(), ".pi/workspaces/pi-workflows");
const STATE_FILE = join(WF_ROOT, "state.json");
const ARTIFACT_DIR = join(WF_ROOT, "artifacts");
const PORT = Number(process.env.TEAM_PI_PORT ?? 9800);
const UI_ROOT = join(import.meta.dir, "../dist/ui");
const AGENT_DIR = join(homedir(), ".pi/agent");

// ponytail: .env 仅支持 KEY=VALUE（当前团队模板正是此格式）；需要引号/展开时再换 dotenv
const envFile = join(WF_ROOT, ".env");
if (existsSync(envFile)) for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
  const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
}

const projectConfigFile = (project = "hlk-be-parent") => join(WF_ROOT, "projects", project, "workspace.json");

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

const NEXT: Record<Stage, Stage[]> = {
  picked: ["confirmed"], confirmed: ["developing"], developing: ["done"],
  done: ["cased", "developing"], cased: ["deployed"], deployed: [],
};

// ---------- 状态 ----------
interface Artifact { at: string; verdict?: "PASS" | "FAIL"; ref: string; reply?: string }
interface Ticket { id: string; stage: Stage; worktree?: string; project?: string; updatedAt: string; artifacts?: Partial<Record<Stage, Artifact>> }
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

// ---------- 角色会话（边界：工具白名单 × cwd × bash 子命令过滤）----------
const sessions = new Map<string, AgentSession>();     // key: `${ticketId}:${role}`
const lastReplyOf = new Map<string, string>();

// ---------- SSE 事件总线（对齐 Hermes：工具调用/阶段推进实时可见）----------
// ponytail: 内存广播，无历史回放——刷新页面丢旧事件可接受，UI 有 /state 兜底
type Listener = (data: string) => void;
const listeners = new Set<Listener>();
const emit = (event: object) => {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const l of listeners) l(frame);
};

function resolveCwd(role: RoleCfg, t: Ticket): string {
  if (role.cwd === "$worktree") {
    if (!t.worktree) throw new Error(`工单 ${t.id} 未钉 worktree，写角色拒绝召唤（POST /pin 先钉）`);
    return t.worktree;
  }
  // ponytail: $repo = worktree 所在 repo 根；没钉的用 pi-workflows hlk repo 兜底
  return t.worktree ? join(t.worktree, "..") : join(WF_ROOT, "projects", t.project ?? "hlk-be-parent", "repo");
}

async function runRole(ticketId: string, roleName: string, opts?: { thinking?: string }): Promise<{ reply: string; verdict?: "PASS" | "FAIL" }> {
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
  // 会话级 thinking 覆盖（UI 切档后下一轮生效，Hermes 同款）
  if (session && opts?.thinking) session.setThinkingLevel(opts.thinking as any);
  if (!session) {
    const [, roleThinking] = role.model.split(":");
    const enabledExtensions = listMcp(projectConfigFile(t.project)).filter((x) => x.enabled).map((x) => resolvePath(WF_ROOT, x.path));
    const settingsManager = SettingsManager.create(cwd, AGENT_DIR);
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: AGENT_DIR, settingsManager,
      noExtensions: true,
      additionalExtensionPaths: enabledExtensions,
    });
    await resourceLoader.reload();
    const constrainedBash = role.tools.includes("bash");
    const activeTools = role.tools.map((x) => x === "bash" ? "safe_bash" : x);
    const { session: s } = await createAgentSession({
      cwd,
      tools: activeTools,
      customTools: constrainedBash ? [createSafeBash(cwd, role)] : undefined,
      thinkingLevel: (opts?.thinking ?? roleThinking ?? "high") as any,
      resourceLoader,
      // ponytail: model 传 id 需要 modelRuntime 解析，首版用默认模型+thinking 分档
    });
    session = s;
    sessions.set(key, s);
    s.subscribe((e: any) => { if (process.env.DEBUG_EVT) console.log("[evt]", e?.type, e?.assistantMessageEvent?.type ?? "");
      if (e?.type === "message_end" && e.message?.role === "assistant") {
        const c = e.message.content;
        const text = Array.isArray(c) ? c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n") : String(c ?? "");
        if (text) lastReplyOf.set(key, text);
      }
      // SSE：工具调用/思考/增量实时推给 UI（对齐 Hermes 事件流）
      if (e?.type === "tool_execution_start") emit({ key, type: "tool", name: e.toolName, args: e.args });
      else if (e?.type === "message_update") {
        const ev = e.assistantMessageEvent;
        if (ev?.type === "thinking_delta" && ev.delta) emit({ key, type: "thinking", text: String(ev.delta).slice(0, 300) });
        else if (ev?.type === "text_delta" && ev.delta) emit({ key, type: "delta", text: String(ev.delta).slice(0, 200) });
      }
      else if (e?.type === "agent_end" || e?.type === "agent_settled") emit({ key, type: "done" });
    });
    // 角色边界写进首条消息（prompt 层；工具白名单是进程级，双层）
    await session.prompt(`${role.systemPrompt}\n\ncwd=${cwd}（钉定，勿越界）。\nbash 约束：${JSON.stringify(role.bashAllowlist ?? role.bashDenylist ?? "无")}。每次 bash 前自检是否命中约束，不命中就换 read 工具。`);
  }
  return { reply: lastReplyOf.get(key) ?? "" };
}

// 阶段执行：产物落盘 + verdict 解析
async function execStage(id: string, stage: Stage): Promise<Artifact> {
  const cfg = WORKFLOW[stage];
  if (!cfg.role) throw new Error(`阶段 ${stage} 无绑定角色`);
  const t = upsert(id);
  const ctx = [
    `工单 ${id}，阶段 ${stage}。`,
    t.worktree ? `worktree: ${t.worktree}` : "",
    ...Object.entries(t.artifacts ?? {}).flatMap(([st, a]) =>
      a ? [`前序产物(${st}): ${a.ref}${a.verdict ? ` verdict=${a.verdict}` : ""}`] : []),
  ].filter(Boolean).join("\n");
  // ponytail: 阶段 prompt 直接用 role.systemPrompt + 上下文；正式 prompt 模板进 pi-workflows/prompts/ 后从这里读
  const key = `${id}:${cfg.role}`;
  const { session } = await (async () => {
    await runRole(id, cfg.role!); // 复用会话建立逻辑
    return { session: sessions.get(key)! };
  })();
  await session.prompt(`${ctx}\n\n执行本阶段职责，产出写入回复。`);
  await session.waitForIdle();
  const reply = lastReplyOf.get(key) ?? "";
  const verdict = /VERDICT:\s*(PASS|FAIL)/.exec(reply)?.[1] as "PASS" | "FAIL" | undefined;

  mkdirSync(join(ARTIFACT_DIR, id), { recursive: true });
  const ref = join(ARTIFACT_DIR, id, `${stage}.md`);
  writeFileSync(ref, reply);
  const artifact: Artifact = { at: new Date().toISOString(), ref, reply: reply.slice(0, 2000) };
  if (verdict) artifact.verdict = verdict;

  const s = loadState();
  s.tickets[id]!.artifacts = { ...(s.tickets[id]!.artifacts ?? {}), [stage]: artifact };
  saveState(s);
  return artifact;
}

// ---------- advance：唯一状态变更入口（门控+钩子）----------
export async function advance(id: string, to: Stage, confirm = false): Promise<Ticket & { artifact?: Artifact }> {
  const s = loadState();
  const t = s.tickets[id] ?? upsert(id);
  if (!NEXT[t.stage]?.includes(to)) throw new Error(`非法流转: ${t.stage} → ${to}（工单 ${id}）`);
  const cfg = WORKFLOW[to];
  if (cfg?.gate === "human" && !confirm) throw new Error(`阶段 ${to} 是人工闸门，需 confirm:true`);

  if (cfg?.auto && cfg.role) {
    const artifact = await execStage(id, to);
    if (cfg.gate === "review-pass" && artifact.verdict === "FAIL") {
      return { ...t, artifact }; // 弹回 developing：调用方看 verdict 自行 advance(developing)
    }
  }
  const st = loadState();
  st.tickets[id]!.stage = to; st.tickets[id]!.updatedAt = new Date().toISOString(); saveState(st);
  return { ...st.tickets[id]!, ...(cfg?.auto ? { artifact: st.tickets[id]!.artifacts?.[to] } : {}) };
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
  sessions.clear(); lastReplyOf.clear();
  return count;
}

// ---------- 供应商（读 pi auth.json + models-store.json；写回 auth.json）----------
// ponytail: 不自建 provider 存储——pi 的 models-store.json 是模型目录（只读），auth.json 是密钥（读写）
const AUTH_FILE = join(AGENT_DIR, "auth.json");
const MODELS_FILE = join(AGENT_DIR, "models-store.json");

interface ProviderInfo { name: string; hasKey: boolean; baseUrl?: string; models: { id: string; name: string; reasoning: boolean }[] }

function listProviders(): ProviderInfo[] {
  const auth = existsSync(AUTH_FILE) ? JSON.parse(readFileSync(AUTH_FILE, "utf8")) : {};
  const store = existsSync(MODELS_FILE) ? JSON.parse(readFileSync(MODELS_FILE, "utf8")) : {};
  const names = new Set([...Object.keys(auth), ...Object.keys(store)]);
  return [...names].filter((n) => n !== "schemaVersion").map((name) => ({
    name,
    hasKey: Boolean(auth[name]?.key),
    baseUrl: store[name]?.models?.[0]?.baseUrl,
    models: (store[name]?.models ?? []).map((m: any) => ({ id: m.id, name: m.name ?? m.id, reasoning: Boolean(m.reasoning) })),
  }));
}

function saveProviderKey(name: string, apiKey: string): void {
  if (!/^[a-z0-9_-]+$/i.test(name)) throw new Error("供应商名仅限字母数字-_");
  const auth = existsSync(AUTH_FILE) ? JSON.parse(readFileSync(AUTH_FILE, "utf8")) : {};
  auth[name] = { type: auth[name]?.type ?? "api", key: apiKey };
  writeFileSync(AUTH_FILE, JSON.stringify(auth, null, 2));
}

function loadSkillsList() {
  const dir = join(WF_ROOT, "_shared", "skills");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((name) => {
    const md = join(dir, name, "SKILL.md");
    if (!existsSync(md)) return null;
    const m = /^description:\s*(.+)$/m.exec(readFileSync(md, "utf8"));
    return { name, description: m?.[1]?.replace(/^["']|["']$/g, "").slice(0, 120) ?? "" };
  }).filter(Boolean);
}

// ---------- 工作区（projects/*/ + agents/*）----------
// ponytail: 目录即工作区，workspace.json 存在即合法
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

let currentWorkspace = "hlk-be-parent";
const workspaceFile = () => projectConfigFile(currentWorkspace);

// ---------- scheduler（收编 launchd ticket_watch；单阶段工作流 + cron 触发）----------
// ponytail: cron 解析用极简 5 字段匹配（分 时 日 月 周），足够 */30 与每日场景；不引库
interface SchedTask { name: string; cron: string; role: string; prompt: string; enabled: boolean; lastRun?: { at: string; reply: string; ok: boolean } }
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

async function runTask(name: string): Promise<SchedTask> {
  const tasks = loadSched();
  const task = tasks[name];
  if (!task) throw new Error(`未知任务 ${name}`);
  // 定时任务走 ops/explorer 等只读角色，无工单 → 门控跳过（runRole 的门控只拦写角色）
  const fakeTicket = `sched:${name}`;
  pinWorktree(fakeTicket, join(WF_ROOT, "projects", "hlk-be-parent", "repo"));
  await runRole(fakeTicket, task.role);
  const key = `${fakeTicket}:${task.role}`;
  const session = sessions.get(key)!;
  await session.prompt(task.prompt);
  await session.waitForIdle();
  const reply = lastReplyOf.get(key) ?? "";
  task.lastRun = { at: new Date().toISOString(), reply: reply.slice(0, 2000), ok: reply.length > 0 };
  tasks[name] = task; saveSched(tasks);
  // ponytail: 企微通知——有 webhook 才发，失败不阻塞
  const hook = process.env.WECOM_WEBHOOK;
  if (hook) fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ msgtype: "text", text: { content: `【${name}】\n${reply.slice(0, 800)}` } }) }).catch(() => {});
  return task;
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
    "GET /state": () => new Response(readFileSync(STATE_FILE, "utf8"), { headers: { "content-type": "application/json" } }),
    "GET /events": () => {
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          const send: Listener = (frame) => { try { controller.enqueue(enc.encode(frame)); } catch { listeners.delete(send); } };
          listeners.add(send);
          // ponytail: 定期注释帧防代理超时 + 作为存活信号
          const keepAlive = setInterval(() => { try { controller.enqueue(enc.encode(": ka\n\n")); } catch { clearInterval(keepAlive); listeners.delete(send); } }, 15000);
          (send as any)._ka = keepAlive;
        },
        cancel() { /* 单连接场景：断开由 enqueue throw 兜底清理 */ },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    },
    "GET /roles": () => Response.json(ROLES),
    "POST /pin": async (req) => {
      const { id, worktree, project } = await req.json();
      return Response.json(pinWorktree(id, worktree, project));
    },
    "POST /advance": async (req) => {
      const { id, to, confirm } = await req.json();
      try { return Response.json(await advance(id, to, confirm)); }
      catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /prompt": async (req): Promise<Response> => {
      // {id, message} 默认角色=当前阶段绑定；{id, role, message} 显式召唤（受门控）
      try {
        const { id, message, role, thinking } = await req.json();
        const t = upsert(id);
        const roleName = role ?? WORKFLOW[t.stage]?.role;
        if (!roleName) return Response.json({ error: `阶段 ${t.stage} 无绑定角色，显式传 role` }, { status: 400 });
        await runRole(id, roleName, thinking ? { thinking } : undefined); // 建立/复用会话 + 门控校验
        const key = `${id}:${roleName}`;
        const session = sessions.get(key)!;
        // Hermes 同款：运行中插话 → steer 排队，不再报错
        if (session.agent.state.isStreaming) { await session.steer(message); return Response.json({ reply: "", queued: true }); }
        await session.prompt(message);
        await session.waitForIdle();
        return Response.json({ reply: lastReplyOf.get(key) ?? "" });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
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
    "GET /providers": () => Response.json(listProviders()),
    "POST /providers": async (req) => {
      // ponytail: 只管 key 落盘；连接测试用 pi 真源（models-store 的 baseUrl + key 发一次 chat）
      try { const { name, apiKey } = await req.json(); saveProviderKey(name, apiKey); return Response.json({ ok: true }); }
      catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "GET /workspaces": () => Response.json({ current: currentWorkspace, list: listWorkspaces() }),
    "POST /workspaces/select": async (req) => {
      const { name } = await req.json();
      if (!existsSync(join(WF_ROOT, "projects", name)) && !existsSync(join(WF_ROOT, "agents", name))) return Response.json({ error: `未知工作区 ${name}` }, { status: 404 });
      currentWorkspace = name;
      reloadSessions();
      return Response.json({ current: currentWorkspace });
    },
  };

  Bun.serve({
    port: PORT,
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
  startScheduler();
}
