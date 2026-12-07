// channels.ts — P0-c 渠道域：定时任务 runner + 企微频道连接（启动/热重连/保存）
// 纯移动自 kernel.ts；agent 能力来自 core/agent，workspace 单例来自 core/workspace
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "./paths";
import { getCurrentWorkspace, workspaceConfigFile } from "./workspace";
import { loadSched, saveSched, cronMatches, type SchedTask } from "./scheduler";
import { appendHist } from "./history";
import { loadState, saveState, pinWorktree } from "./tickets";
import { upsertChannelConv } from "./conv-store";
import { curSeq, setActiveSeq, writeHist } from "./history";
import { runRole, sessions, withAgentSlot, runPromptSafe, lastReplyOf, lastErrorOf, disposeSessionsOfRole, watchArm } from "./agent";
import { splitReplyAndFiles } from "../wecom-file-policy";

export const taskRunning = new Set<string>();
// 频道文件发送：只认模型回复里显式写出的「📎文件: <绝对路径>」行，最多 3 个，由 channel-wecom 的策略校验能否发送。
// 不做兜底猜测：此前会从「用户消息 + 回复正文」里正则抽出 docs/*.md 路径自动补发——群成员发一句
// 「xxx/docs/a.md」就能取走文件，日志类角色处理的又恰恰是不可信输入。发文件只能由模型显式指令触发。
async function replyWithAttachments(reply: (p: any) => Promise<void>, text: string): Promise<void> {
  const { body, files } = splitReplyAndFiles(text);
  if (body) await reply(body.slice(0, 4000));
  for (const fp of files) await reply({ file: fp });
}

// ponytail: 角色配置版本哨兵——roles.json mtime 变化时 dispose 相关角色旧会话（agent.state 持旧 systemPrompt/工具），频道消息进来才重建（同 UI /roles/save 的 markAgentDirty 语义）
let rolesMtimeMs = 0;
let changedRoles: Set<string> | null = null; // 角色配置变更后的待重置集合（频道消息时对相关会话开新线）
function refreshRolesIfChanged(): void {
  try {
    const m = statSync(join(WF_ROOT, "roles.json")).mtimeMs;
    if (rolesMtimeMs && Math.abs(m - rolesMtimeMs) > 1) {
      const roles = JSON.parse(readFileSync(join(WF_ROOT, "roles.json"), "utf8"));
      changedRoles = new Set(Object.keys(roles));
      for (const name of Object.keys(roles)) { const n = disposeSessionsOfRole(name); if (n) console.log(`[wecom] roles.json 变更，已重建 ${name} 会话 x${n}`); }
    }
    rolesMtimeMs = m;
  } catch { /* roles.json 缺失/读取失败不阻断消息 */ }
}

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
  await withAgentSlot(session.agent.state.model.provider, () => { watchArm(key); return runPromptSafe(key, session, task.prompt); }, key); // 每轮武装：复用会话的定时任务轮也有僵死兜底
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
        refreshRolesIfChanged(); // roles.json 变更 → dispose 旧会话，本条消息用新配置重建（新工具/新提示词立即生效）
        // "日志 " 前缀强制走 logbot（覆盖频道默认角色，任何机器人都能查日志）
        const isLog = text.startsWith("日志");
        const roleName = isLog ? "logbot" : cfg.role;
        const query = isLog ? text.slice(2).trim() : text;
        if (!query) { await reply(`用法：日志 <报错关键字 | traceId>`); return; }
        // ponytail: 频道独立会话 ticket（不混全局对话）；channel 标记供 UI 分组
        const tid = `wecom:${cfg.name}`;
        if (changedRoles?.has(roleName)) {
          // 角色配置刚变更：该频道会话开新线（旧对话含大量"发不了"等过时结论，不再污染新上下文）
          const key = `${tid}:${roleName}`;
          const next = curSeq(key) + 1;
          writeHist(key, next, { msgs: [] });
          setActiveSeq(key, next);
          changedRoles.delete(roleName);
          console.log(`[wecom] ${key} 角色已更新，历史开新线 seq=${next}`);
        }
        await runRole(tid, roleName);
        upsertChannelConv(cfg.name, roleName, getCurrentWorkspace()); // v11 会话页一等公民：频道对话写 convs.json（channel 字段=频道名，UI 按此分组）
        { const s = loadState(); const t = s.tickets[tid]; t.channel = cfg.name; if (!t.alias) t.alias = `频道 · ${cfg.name}`; t.project = getCurrentWorkspace(); saveState(s); }
        const session = sessions.get(`${tid}:${roleName}`)!;
        appendHist(`${tid}:${roleName}`, "user", text); // ponytail: 企微用户消息落瘦历史（UI /history 才能看到用户侧内容）
        await reply(`[${cfg.name}] 已收到，正在处理：${text.slice(0, 100)}`);
        // ponytail: 生成中插话走 steer（同任务内生效）；steer 失败（provider 不支持/竞态落定）回退排队直发——消息绝不静默丢
        if (session.agent.state.isStreaming) {
          try {
            await session.steer(query);
            await reply("⏳ 上一条还在处理，本条已并入当前任务");
          } catch (e: any) {
            await withAgentSlot(session.agent.state.model.provider, () => {
              watchArm(`${tid}:${roleName}`);
              return runPromptSafe(`${tid}:${roleName}`, session, query);
            }, `${tid}:${roleName}`);
            await replyWithAttachments(reply, lastReplyOf.get(`${tid}:${roleName}`) ?? "（无回复）");
          }
          return;
        }
        await withAgentSlot(session.agent.state.model.provider, () => {
          watchArm(`${tid}:${roleName}`); // 每轮武装：复用频道会话的轮次也有僵死兜底
          return runPromptSafe(`${tid}:${roleName}`, session, query);
        }, `${tid}:${roleName}`);
        await replyWithAttachments(reply, lastReplyOf.get(`${tid}:${roleName}`) ?? "（无回复）");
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
      // ponytail: 频道会话与频道配置同步——保存频道即建/刷新 convs.json 侧的频道会话（UI 会话页按频道分组立即可见）
      for (const c of ws.wecomChannels) if (c.enabled !== false) upsertChannelConv(c.name, c.role, getCurrentWorkspace());
      const { connectAll } = await import("../channel-wecom");
      const connected = connectAll(WF_ROOT, f, async (cfg, _chatId, text, reply) => {
        try {
        refreshRolesIfChanged();
        const isLog = text.startsWith("日志");
        const roleName = isLog ? "logbot" : cfg.role;
          const query = isLog ? text.slice(2).trim() : text;
          if (!query) { await reply("用法：日志 <报错关键字 | traceId>"); return; }
          await runRole("__global__", roleName);
          const session = sessions.get(`__global__:${roleName}`)!;
          await reply(`[${cfg.name}] 已收到，正在处理：${text.slice(0, 100)}`);
          await withAgentSlot(session.agent.state.model.provider, () => {
            watchArm(`__global__:${roleName}`);
            return runPromptSafe(`__global__:${roleName}`, session, query); // 裸 prompt→runPromptSafe：异常发终态帧，不再静默吞
          }, `__global__:${roleName}`);
          await replyWithAttachments(reply, lastReplyOf.get(`__global__:${roleName}`) ?? "（无回复）");
        } catch (e: any) { await reply(`[${cfg.name}] 处理失败：${e.message}`); }
      });
      return Response.json({ ok: true, connected });
}
