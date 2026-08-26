// kernel.ts — 团队 pi-agent 核心：状态机优先（不是聊天优先）
// 差异化三件事（Wa-PiAgent 没有的）：
//   1. 工单 = 一等公民：/pick→/done 生命周期写 state.json，断点续跑
//   2. 会话钉 worktree：feature 分支的会话 cwd 物理隔离，不会在 develop 上干活
//   3. 规范仓库 = 事实源：prompts/skills 从 pi-workflows git 仓库读，MR 评审后生效
// ponytail: 不做 GUI/WebSocket/多角色剧场——HTTP + SSE 起步，curl 可测。
import { createAgentSession, type AgentSession } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const WF_ROOT = process.env.PI_WORKFLOWS_ROOT ?? join(homedir(), ".pi/workspaces/pi-workflows");
const STATE_FILE = join(WF_ROOT, "state.json");
const PORT = Number(process.env.PORT ?? 9800);

// ---------- 状态机 ----------
type Stage = "picked" | "confirmed" | "developing" | "done" | "cased" | "deployed";
const NEXT: Record<Stage, Stage[]> = {
  picked: ["confirmed"], confirmed: ["developing"], developing: ["done"],
  done: ["cased", "developing"], cased: ["deployed"], deployed: [],
};
interface Ticket { id: string; stage: Stage; worktree?: string; updatedAt: string }
interface State { tickets: Record<string, Ticket> }

const loadState = (): State =>
  existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : { tickets: {} };
const saveState = (s: State) => writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));

export function advance(id: string, to: Stage): Ticket {
  const s = loadState();
  const t = s.tickets[id] ?? { id, stage: "picked" as Stage, updatedAt: "" };
  if (!NEXT[t.stage]?.includes(to)) throw new Error(`非法流转: ${t.stage} → ${to}（工单 ${id}）`);
  t.stage = to; t.updatedAt = new Date().toISOString();
  s.tickets[id] = t; saveState(s);
  return t;
}

export function pinWorktree(id: string, worktree: string): Ticket {
  const s = loadState();
  const t = s.tickets[id] ?? { id, stage: "picked" as Stage, updatedAt: "" };
  t.worktree = worktree; t.updatedAt = new Date().toISOString();
  s.tickets[id] = t; saveState(s);
  return t;
}

// ponytail: 状态机单测内嵌，跑 kernel 前先自检
if (import.meta.main && process.argv.includes("--selftest")) {
  const backup = existsSync(STATE_FILE) ? readFileSync(STATE_FILE, "utf8") : null;
  try {
    const t = advance("TEST-1", "confirmed");
    console.assert(t.stage === "confirmed", "advance ok");
    let threw = false;
    try { advance("TEST-1", "cased"); } catch { threw = true; }
    console.assert(threw, "illegal transition rejected");
    pinWorktree("TEST-1", "/tmp/wt");
    console.log("✓ state machine selftest");
  } finally {
    backup !== null ? writeFileSync(STATE_FILE, backup) : (() => {})();
  }
  process.exit(0);
}

// ---------- 会话管理（cwd 钉 worktree）----------
const sessions = new Map<string, AgentSession>();
const lastReplyOf = new Map<string, string>();

async function getSession(ticketId: string): Promise<{ session: AgentSession; onReply: () => string }> {
  const t = loadState().tickets[ticketId];
  if (!t) throw new Error(`未知工单 ${ticketId}，先 /pick`);
  const cwd = t.worktree ?? "/tmp"; // ponytail: 未钉 worktree 的先落 /tmp，防误改
  const existing = sessions.get(ticketId);
  if (existing) return { session: existing, onReply: () => lastReplyOf.get(ticketId) ?? "" };

  // 从事件流收集最后一条 assistant 文本（Agent 不暴露 messages）
  const { session } = await createAgentSession({ cwd });
  session.subscribe((e: any) => {
    if (e?.type === "message_end" && e.message?.role === "assistant") {
      const c = e.message.content;
      const text = Array.isArray(c) ? c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n") : String(c ?? "");
      if (text) lastReplyOf.set(ticketId, text);
    }
  });
  sessions.set(ticketId, session);
  return { session, onReply: () => lastReplyOf.get(ticketId) ?? "" };
}

// ---------- HTTP ----------
if (import.meta.main) {
  const routes: Record<string, (req: Request) => Promise<Response> | Response> = {
    "GET /state": () => new Response(readFileSync(STATE_FILE, "utf8"), { headers: { "content-type": "application/json" } }),
    "POST /advance": async (req) => {
      const { id, to } = await req.json();
      try { return Response.json(advance(id, to)); }
      catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /pin": async (req) => {
      const { id, worktree } = await req.json();
      return Response.json(pinWorktree(id, worktree));
    },
    "POST /prompt": async (req): Promise<Response> => {
      const { id, message } = await req.json();
      const { session, onReply } = await getSession(id);
      await session.prompt(message);
      await session.waitForIdle();
      return Response.json({ reply: onReply() });
    },
  };

  Bun.serve({
    port: PORT,
    async fetch(req) {
      const key = `${req.method} ${new URL(req.url).pathname}`;
      const h = routes[key];
      return h ? await h(req) : new Response("not found", { status: 404 });
    },
  });
  console.log(`team-pi-agent kernel → http://localhost:${PORT}  (state: ${STATE_FILE})`);
}
