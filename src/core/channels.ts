// channels.ts — P0-c 渠道域：定时任务 runner + 企微频道连接（启动/热重连/保存）
// 纯移动自 kernel.ts；agent 能力来自 core/agent，workspace 单例来自 core/workspace
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "./paths";
import { getCurrentWorkspace, workspaceConfigFile } from "./workspace";
import { loadSched, saveSched, cronMatches, type SchedTask } from "./scheduler";
import { appendHist } from "./history";
import { loadState, saveState, pinWorktree } from "./tickets";
import { runRole, sessions, withAgentSlot, runPromptSafe, lastReplyOf, lastErrorOf } from "./agent";

export const taskRunning = new Set<string>();
export async function runTask(name: string): Promise<SchedTask & { skipped?: boolean }> {
  if (taskRunning.has(name)) return { ...loadSched()[name], skipped: true };
  taskRunning.add(name);
  try {
  const tasks = loadSched();
  const task = tasks[name];
  if (!task) throw new Error(`未知任务 ${name}`);
  // 定时任务走 ops/explorer 等只读角色，无工单 → 门控跳过（runRole 的门控只拦写角色）
  const fakeTicket = `sched:${name}`;
  pinWorktree(fakeTicket, join(WF_ROOT, "projects", getCurrentWorkspace(), "repo"));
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
export function startScheduler() {
  if (schedTimer) return;
  schedTimer = setInterval(() => {
    const now = new Date();
    for (const [name, t] of Object.entries(loadSched())) {
      if (t.enabled && cronMatches(t.cron, now)) runTask(name).catch((e) => console.error(`[sched:${name}]`, e.message));
    }
  }, 60_000);
}


// 启动企微多频道（kernel main 调用；workspace.json wecomChannels 数组）
export async function startChannels() {
  // ponytail: 企微多频道——每个 bot 固定角色（workspace.json wecomChannels 数组），消息按频道角色路由
  try {
    const { connectAll } = await import("../channel-wecom");
    const n = connectAll(WF_ROOT, workspaceConfigFile(getCurrentWorkspace()), async (cfg, _chatId, text, reply) => {
      try {
        // "日志 " 前缀强制走 logbot（覆盖频道默认角色，任何机器人都能查日志）
        const isLog = text.startsWith("日志");
        const roleName = isLog ? "logbot" : cfg.role;
        const query = isLog ? text.slice(2).trim() : text;
        if (!query) { await reply(`用法：日志 <报错关键字 | traceId>`); return; }
        // ponytail: 频道独立会话 ticket（不混全局对话）；channel 标记供 UI 分组
        const tid = `wecom:${cfg.name}`;
        await runRole(tid, roleName);
        { const s = loadState(); const t = s.tickets[tid]; t.channel = cfg.name; if (!t.alias) t.alias = `频道 · ${cfg.name}`; t.project = getCurrentWorkspace(); saveState(s); }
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
}

// UI 保存频道配置后热重连（POST /wecom-channels/save）
export async function saveWecomChannels(req: Request): Promise<Response> {
  const { channels } = await req.json();
      if (!Array.isArray(channels)) return Response.json({ error: "channels 数组必填" }, { status: 400 });
      for (const c of channels) if (!c.name || !c.botId || !c.secret || !c.role) return Response.json({ error: "每条频道需 name/botId/secret/role" }, { status: 400 });
      const f = workspaceConfigFile(getCurrentWorkspace());
      const ws = (() => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return {}; } })();
      ws.wecomChannels = channels.map((c: any) => ({ name: String(c.name), botId: String(c.botId), secret: String(c.secret), role: String(c.role), enabled: c.enabled !== false }));
      writeFileSync(f, JSON.stringify(ws, null, 2) + "\n");
      const { connectAll } = await import("../channel-wecom");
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
}
