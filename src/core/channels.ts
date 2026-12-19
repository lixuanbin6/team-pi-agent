// channels.ts — P0-c 渠道域：定时任务 runner + 企微频道连接（启动/热重连/保存）
// 纯移动自 kernel.ts；agent 能力来自 core/agent，workspace 单例来自 core/workspace
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT, AGENT_DIR } from "./paths";
import { resolveWecomWebhook } from "./notify";
import { getCurrentWorkspace, workspaceConfigFile } from "./workspace";
import { loadSched, saveSched, isDue, appendExecRecord, reconcileMissedTasks, type SchedTask } from "./scheduler";
import { appendHist, curSeq, histFile, readHistFile, setActiveSeq, writeHist, type HistMsg } from "./history";
import { shouldRotateChannelLine, lastMsgAtOf, estimateHistTokens, carryOverPrefixFor } from "./channel-line";
import { replyOrNotice } from "./context-handoff";
import { loadState, saveState, pinWorktree } from "./tickets";
import { upsertChannelConv } from "./conv-store";
import { audit } from "./audit";
import { runRole, sessions, withAgentSlot, runPromptSafe, onSlotQueue, lastReplyOf, disposeSession, disposeSessionsOfRole, watchArm, memoryReinjectPrefix, enqueueQueued, drainQueue, pendingQueue, isQueuePaused, isDraining, toImages } from "./agent";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { mergeChannelSecret } from "../wecom-secret";
import { splitReplyAndFiles } from "../wecom-file-policy";
import { chunkByBytes } from "../channels/chunk";
import { safeDiffRoleConfig } from "../role-config";
import type { ChannelAdapter, ChannelMessageHandler, InboundMessage, ReplyPayload } from "../channels/types";
import { matchCommand, createCommandThrottle, HELP_TEXT, statusReply, unknownCommandReply, planNewLine } from "../channels/commands";
import { startReplyStream, passiveWindowExpired } from "../channels/reply-stream";

export const taskRunning = new Set<string>();
// 频道文件发送：只认模型回复里显式写出的「📎文件: <绝对路径>」行，最多 3 个，能否发送由 Adapter 的策略（wecom-file-policy）校验。
// 不做兜底猜测：此前会从「用户消息 + 回复正文」里正则抽出 docs/*.md 路径自动补发——群成员发一句
// 「xxx/docs/a.md」就能取走文件，日志类角色处理的又恰恰是不可信输入。发文件只能由模型显式指令触发。
async function replyWithAttachments(reply: (p: any) => Promise<void>, text: string): Promise<void> {
  const { body, files } = splitReplyAndFiles(text);
  if (body) await replyChunks(body, reply);
  for (const fp of files) await reply({ file: fp });
}

// CU-3 #4（批次 1 任务 1.1）：超上限正文按 UTF-8 字节分片按序发送（此前 slice(0,4000) 直接截断，后半段丢失）。
// 单片失败不阻塞后续片（记日志）；📎文件行已由 splitReplyAndFiles 剥离，不经本函数正文分片。导出供测试验证接线。
export async function replyChunks(body: string, reply: (p: any) => Promise<void>): Promise<void> {
  const chunks = chunkByBytes(body);
  for (let i = 0; i < chunks.length; i++) {
    try { await reply(chunks[i]); }
    catch (e: any) { console.error(`[channels] 回复分片 ${i + 1}/${chunks.length} 发送失败：${String(e?.message ?? e).slice(0, 200)}`); }
  }
}

// CU-3 #3：InboundMessage.image → data URI（HistMsg.image / QueuedMsg.image / toImages 同口径）
const dataUriOf = (img: NonNullable<InboundMessage["image"]>): string => `data:${img.mimeType};base64,${img.data}`;

// ---------- 角色配置变更哨兵 ----------
// 按「内容哈希」比对 roles.json，只重建真正变更的角色；新增一个角色不再中止其他工单正在跑的回合。
// 正在流式的会话不中止（disposeSession 会先 abort），标脏等 runRole 复用时再重建（见 agent.dirtySessions）。
// 此前的做法：mtime 一变就对全部角色 disposeSessionsOfRole——触发时机是下一条企微消息到达，防不胜防。
let rolesRaw: string | null = null;
const changedRoles = new Set<string>(); // 配置变更后需要开新线的角色（历史里含过时结论，不再污染新上下文）
export function refreshRolesIfChanged(): { changed: string[]; added: string[]; removed: string[] } {
  try {
    const raw = readFileSync(join(WF_ROOT, "roles.json"), "utf8");
    if (rolesRaw !== null && raw === rolesRaw) return { changed: [], added: [], removed: [] };
    if (rolesRaw === null) {
      // 首次（内核启动后第一条消息）：只记基线，不当作「全部新增」。否则每次重启所有频道历史都会被开新线。
      rolesRaw = raw;
      return { changed: [], added: [], removed: [] };
    }
    const diff = safeDiffRoleConfig(rolesRaw, raw);
    if (!diff.parsed) {
      // 配置写坏了（多半是编辑器写到一半）：什么都不动，也不更新基线——修好后下一行仍按「上次的好配置」比对
      console.error("[wecom] roles.json 解析失败，沿用旧会话，修正后自动生效");
      return { changed: [], added: [], removed: [] };
    }
    const affected = [...diff.changed, ...diff.removed];
    for (const name of [...diff.changed, ...diff.added]) changedRoles.add(name);
    for (const name of affected) {
      const n = disposeSessionsOfRole(name, { skipStreaming: true });
      if (n) console.log(`[wecom] roles.json 变更，已重建 ${name} 会话 x${n}（流式中的会话标脏，空闲后重建）`);
    }
    rolesRaw = raw;
    return diff;
  } catch { /* roles.json 缺失/读取失败不阻断消息 */ return { changed: [], added: [], removed: [] }; }
}
/** 测试用：重置哨兵状态 */
export function resetRoleSentinelForTest(): void { rolesRaw = null; changedRoles.clear(); }

// ---------- 会话换线（CC-1）：/new 开线 + 入站自动换线 ----------
/** 开新线（/new 与自动换线共用）：写空历史、seq+1、置为当前线；会话空闲时释放旧会话（流式中的会话切线不打断）。
 *  carryFrom：自动换线时记上一条线的 seq（后续任务生成交接前缀用）；手动 /new、角色变更开线不设。返回新线 seq。 */
export function openNewLine(key: string, opts?: { carryFrom?: number }): number {
  const sess = sessions.get(key);
  const plan = planNewLine(Boolean(sess?.agent.state.isStreaming));
  const next = curSeq(key) + 1;
  writeHist(key, next, { msgs: [], ...(opts?.carryFrom !== undefined ? { carryFrom: opts.carryFrom } : {}) });
  setActiveSeq(key, next);
  if (plan.disposeSession && sess) disposeSession(key);
  return next;
}

/** 入站时的换线判定（CC-1）：仅频道会话（wecom: 前缀，web/工单/定时任务会话不涉）；忙碌（流式中/有排队/队列暂停/队列交付中）不换。
 *  判定依据只认落盘的瘦历史（最后一条消息时间/条数/估算 token）——进程重启后可复现；换线后新线为空，不会被再次换出。
 *  队列交付中（isDraining）必须拦：drainQueue 在 shift → await maybeCompactBeforeSend 的窗口里队列已空、
 *  isStreaming 未置位，此窗口内换线会 openNewLine dispose 掉 drainQueue 手里正要 prompt 的旧 session——
 *  恢复后 prompt 打在已 dispose 的对象上异常被吞，该条排队消息静默丢失（2026-12-19 审查 A）。 */
export function maybeRotateChannelLine(key: string): { rotated: boolean; reason: "ttl" | "budget" | null } {
  if (!key.startsWith("wecom:")) return { rotated: false, reason: null }; // 非频道会话不读历史直接返回
  if (sessions.get(key)?.agent.state.isStreaming || pendingQueue(key).length > 0 || isQueuePaused(key) || isDraining(key)) return { rotated: false, reason: null };
  let msgs: HistMsg[];
  try { msgs = readHistFile(histFile(key, curSeq(key))).msgs; }
  catch (e: any) {
    if (e?.code === "ENOENT") return { rotated: false, reason: null }; // 无历史文件 = 品牌新线，无换线依据
    // 损坏/权限等与 ENOENT 不同：静默吞掉会让排查无门；告警一行后仍按不换线处理（2026-12-19 审查 C）
    console.warn(`[channel-line] ${key} 当前线历史读取失败，按不换线处理：${String(e?.message ?? e)}`);
    return { rotated: false, reason: null };
  }
  const reason = shouldRotateChannelLine({ lastMsgAt: lastMsgAtOf(msgs), msgCount: msgs.length, estTokens: estimateHistTokens(msgs), now: Date.now() });
  if (!reason) return { rotated: false, reason: null };
  const prev = curSeq(key);
  const next = openNewLine(key, { carryFrom: prev });
  console.log(`[channel-line] ${key} 自动换线：reason=${reason} prevSeq=${prev} newSeq=${next}`);
  return { rotated: true, reason };
}

// ---------- 频道消息处理：启动与保存频道共用同一个处理器 ----------
// 此前两处各写一份且已分叉：保存频道后的回调用 __global__ 会话（所有频道混在一起）、不登记频道会话、
// 用户消息不落历史、生成中直接 prompt 到忙碌会话失败后丢消息——直到重启内核才恢复。
// CU-2：签名改为消费归一 InboundMessage（adapter+msg）——handler 不再读任何企微 frame 字段，
// 企微专名从本文件消失（回复合成经 Adapter.replyText/replyFile，tid 前缀 = 渠道 type）。
export type { ChannelMessageHandler } from "../channels/types";

// CU-1 #3：排队消息交付完成后的频道回推——每 key 单飞（同 key 并发排队只推一次最终回复，防逐条轰炸）。
// drainQueue 交付时已 appendHist 落历史；这里等「队列清空且回复值静止」后再推最后一轮回复。
// 为什么要静止确认：drainQueue 的 shift 与 prompt 之间存在 idle 窗口，单次「idle+空」观察会把上一轮的
// 旧回复提前推走；连续两次观察到同一回复值，才保证推的是排队消息自己的回合产出。
const queuedReplyWatchers = new Map<string, Promise<void>>();
function scheduleQueuedReply(key: string, session: AgentSession, reply: (p: any) => Promise<void>): void {
  if (queuedReplyWatchers.has(key)) return; // 已有 watcher：等同一轮 drain 结束，共享一次最终推送
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const p = (async () => {
    try {
      let lastReply = lastReplyOf.get(key) ?? "";
      let stable = 0;
      for (let i = 0; i < 720; i++) { // 上限 ~12 分钟；队列空且回复值静止（连续两次一致）即认为 drain 结束
        try { await session.waitForIdle(); } catch { return; }
                if (pendingQueue(key).length) { stable = 0; await sleep(1000); continue; }
        const cur = replyOrNotice(lastReplyOf.get(key), key);
        if (cur !== lastReply) { lastReply = cur; stable = 0; await sleep(500); continue; } // 回复在演进：交付轮还在跑
        stable++;
        if (stable >= 2) { await replyWithAttachments(reply, cur); return; }
        await sleep(500);
      }
    } catch { /* 回推失败不阻断主流程（历史里已有完整回复） */ }
  })();
  queuedReplyWatchers.set(key, p);
  void p.catch(() => {}).then(() => { if (queuedReplyWatchers.get(key) === p) queuedReplyWatchers.delete(key); });
}

export function makeChannelHandler(): ChannelMessageHandler {
  const cmdThrottle = createCommandThrottle(); // CU-3 #2：指令限频（实例级——delta 重建 handler 时随新实例重置）
  return async (adapter: ChannelAdapter, msg: InboundMessage) => {
    const cfg = adapter.config;
    // 群聊按人分线（2026-12-19）：scope = threadId（群=群id@发送人，私聊=发送人，缺省回落 chatId）。
    // 只用于会话键/指令限频/会话页分组/别名；reply()/pushMessage 的发送目标与审计 object 仍用 msg.chatId。
    const scope = msg.threadId || msg.chatId;
    const msgAt = Date.now(); // 被动时效窗计时起点（CU-3 #1：超窗后被动通道不再尝试，直走主动兑底）
    // 回复合成：文本走被动应答通道（企微 replyStream），「📎文件:」行走文件通道（策略校验在 Adapter 内）。
    // CU-3 #1 超窗兑底：被动通道失败/超窗自动落主动 pushMessage（企微 Adapter 实现 pushMessage，无时效窗）。
    const reply = async (p: ReplyPayload): Promise<void> => {
      if (!passiveWindowExpired(msgAt)) {
        try {
          if (typeof p === "string") return await adapter.replyText(msg, p);
          return await adapter.replyFile(msg, p.file);
        } catch { /* 被动失败 → 落主动 */ }
      }
      if (typeof p === "string") return await adapter.pushMessage(msg.chatId, p);
      if (adapter.pushFile) return await adapter.pushFile(msg.chatId, p.file);
      await adapter.replyText(msg, `⚠ 文件发送被拒（该渠道不支持主动发文件）：${p.file}`);
    };
    try {
      // A2 审计：渠道消息全量落审计（actor = channel:频道:userId；命令也留痕）
      audit(`channel:${cfg.name}:${msg.userId}`, "channel-message", `${adapter.type}:${adapter.name}:${msg.chatId}`, msg.text.slice(0, 100));
      // CU-3 #2：斜杠指令拦截（进站入口处；命中即回复并 return，不进模型会话、不落历史）。
      // 「日志」前缀收编为指令但保留原路由语义（logbot 角色 + 查询串），落历史照旧。
      const cmd = matchCommand(msg.text);
      if (cmd && cmd.command !== "log") {
        if (!cmdThrottle.should(scope, cmd.command)) return; // 窗口内重复指令静默忽略（防 /new 连点重建会话）
        const tid0 = `${adapter.type}:${adapter.name}:${scope}`;
        if (cmd.command === "help") { await reply(HELP_TEXT); return; }
        if (cmd.command === "unknown") { await reply(unknownCommandReply(cmd.arg ?? "")); return; }
        if (cmd.command === "status") {
          const t = loadState().tickets[tid0];
          const key0 = `${tid0}:${cfg.role}`;
          const sess0 = sessions.get(key0);
          await reply(statusReply({ channelName: cfg.name, ticket: t ? { id: t.id, stage: t.stage, alias: t.alias, owner: (t as { owner?: string }).owner } : undefined, roleName: cfg.role, busy: Boolean(sess0?.agent.state.isStreaming), queued: pendingQueue(key0).length }));
          return;
        }
        if (cmd.command === "new") {
          // 重置该聊天会话（对齐 POST /conversations/new 语义）：开新历史线，空闲会话销毁（下次消息重建）；流式中的会话切线不打断
          const key0 = `${tid0}:${cfg.role}`;
          const disposeOld = !sessions.get(key0)?.agent.state.isStreaming; // 与 openNewLine 内部判定同口径（无会话 = 空闲）
          const next = openNewLine(key0);
          await reply(`【${cfg.name}】会话已重置（新对话线 seq=${next}${disposeOld ? "，旧会话已释放" : "，旧回合继续跑完不中断"}）`);
          return;
        }
      }
      refreshRolesIfChanged();
      // "日志 " 前缀强制走 logbot（覆盖频道默认角色，任何机器人都能查日志）——CU-3 收编为指令（matchCommand）
      const isLog = cmd?.command === "log";
      const roleName = isLog ? "logbot" : cfg.role;
      const query = isLog ? (cmd?.arg ?? "") : msg.text;
      if (isLog ? !query : (!query && !msg.image)) { await reply("用法：日志 <报错关键字 | traceId>"); return; }
      // CU-1 #1：会话键加聊天维度——群聊按群隔离、私聊按人隔离。此前 tid 只含频道名，同频道所有群/私聊
      // 共用一个会话，跨人上下文互相可见（串味）。历史会话（旧 tid）不迁移：新映射自然开新会话。
      // 群聊按人分线（2026-12-19）：scope 取代 chatId 作为聊天维度——群聊=群id@发送人，群内互不排队；旧按群线不迁移。
      // CU-2：前缀 = 渠道 type——wecom 时与 CU-1 的 `wecom:{频道}:{chatId}` 逐字节一致（存量会话零迁移）；
      // mock/新渠道天然隔离。chatKind（group|direct）由 Adapter 归一，与 convs 的展示口径一致。
      const tid = `${adapter.type}:${adapter.name}:${scope}`;
      const key = `${tid}:${roleName}`;
      if (changedRoles.has(roleName)) {
        // 角色配置刚变更：该频道会话开新线（旧对话含过时结论，不再污染新上下文）
        const next = curSeq(key) + 1;
        writeHist(key, next, { msgs: [] });
        setActiveSeq(key, next);
        changedRoles.delete(roleName);
        console.log(`[wecom] ${key} 角色已更新，历史开新线 seq=${next}`);
      }
      maybeRotateChannelLine(key); // CC-1：空闲超 TTL 或超单线预算自动换线（忙碌会话在函数内拦截不换；刚开出的空线 lastMsgAt=null 不会被再次换出）
      await runRole(tid, roleName);
      upsertChannelConv(cfg.name, roleName, getCurrentWorkspace(), msg.chatId ? { id: scope, group: msg.chatKind === "group" } : undefined); // 会话页一等公民：频道对话写 convs.json（按频道分组，区分群/私聊；id=scope 群聊按人）
      { const s = loadState(); const t = s.tickets[tid]; if (t) { t.channel = cfg.name; if (!t.alias) t.alias = `频道 · ${cfg.name} · ${scope}`; saveState(s); } }
      // 注意：不把 t.project 改写成「当前」工作区。runRole 用 t.project ?? getCurrentWorkspace() 兜底即可；
      // 此前那行会让频道会话在多工作区下被错误地钉到最后一个活跃工作区。
      const session = sessions.get(key);
      if (!session) { await reply(`[${cfg.name}] 会话未就绪，请稍后重试`); return; }
      // CU-1 #3：忙碌或已有排队 → 入 ticket-queue 通用队列（内存 + pending WAL 同步落盘，重启回灌），
      // 空闲后 drainQueue 按序交付（自带 waitForIdle + draining 去重）。不再走「steer 失败回退直发」——
      // 那条特例路径消息不落 WAL，内核重启即丢，与 Web 端标准不一致。
      if (session.agent.state.isStreaming || pendingQueue(key).length > 0 || isQueuePaused(key)) {
        enqueueQueued(key, query || "（请分析这张图片）", msg.image ? dataUriOf(msg.image) : undefined);
        drainQueue(key, session);
        await reply(`[${cfg.name}] ⏳ 上一条还在处理，本条已排队（完成后自动处理，重启不丢）`);
        scheduleQueuedReply(key, session, reply);
        return;
      }
      // CU-3 #3：图片双通道（对齐 Web 端粘贴图）：模型侧 image content + 文本附落盘路径（路径型视觉工具同图可用）
      const img = msg.image;
      const imagePathNote = img?.path ? `\n\n[附件] 图片已保存: ${img.path}` : "";
      const carry = carryOverPrefixFor(key); // CC-1b：自动换线后的第一条消息带上一线最近问答摘录（必须在 appendHist 前取：落了 user 消息就不再带）
      const promptText = `${query || "（请分析这张图片）"}${imagePathNote}`;
      appendHist(key, "user", msg.text, msg.image ? dataUriOf(msg.image) : undefined); // 企微用户消息落瘦历史（UI /history 才能看到用户侧内容）；排队路径由 drainQueue 交付时落，不重复落
      await reply(`[${cfg.name}] 已收到，正在处理：${(msg.text || "图片").slice(0, 100)}`);
      // CU-3 #1：增量流式（500ms 节流，企微 replyStream 同 streamId 全量替换；不支持流式的渠道/消息自动降级整段回复）
      const stream = img ? null : startReplyStream(adapter, msg, session); // 图片消息不开启流式（终态要附文件行，降级路径更稳）
      const memReinject = await memoryReinjectPrefix(key); // G4：续会话/压缩后补注记忆（非 dirty 返回空串）
      // 2026-12-19 多人使用：等并发槽位期间把排位发到企微会话（每轮最多一次；发送失败吞掉；finally 注销防泄漏）
      let queueNotified = false;
      const offSlotQueue = onSlotQueue((k, position) => {
        if (k !== key || queueNotified) return;
        queueNotified = true;
        void reply(`[${cfg.name}] ⏳ 目前任务较多，你排在第 ${position} 位，马上轮到`).catch(() => {});
      });
      try {
        await withAgentSlot(session.agent.state.model.provider, () => { watchArm(key); return runPromptSafe(key, session, `${carry}${memReinject}${promptText}`, img ? { images: toImages(dataUriOf(img)) } : undefined); }, key); // 每轮武装：复用频道会话的轮次也有僵死兜底
      } finally {
        offSlotQueue();
      }
      const full = replyOrNotice(lastReplyOf.get(key), key); // 本轮只产出上下文压缩交接稿时，不发交接稿、不发上一轮旧回复，改发提示
      if (stream) {
        // 流式：终态全文经 finish 送达（超窗/失败已内落主动通道）；此处只补发「📎文件」行，不再重复整段正文
        const { body, files } = splitReplyAndFiles(full);
        const via = await stream.stop(body || "（无回复）");
        for (const fp of files) await reply({ file: fp });
        if (via.via === "failed") await replyChunks((body || full), reply); // 双通道全灭：分片按序最后再试（原 slice(0,4000) 截断）
      } else {
        await replyWithAttachments(reply, full);
      }
    } catch (e: any) { await reply(`[${cfg.name}] 处理失败：${e.message}`); }
  };
}

export async function startChannels() {
  // 频道启动：读 workspace.json channels[]（兼容旧 wecomChannels）→ delta reconcile（首启 = 全量连接）
  try {
    const { reconcileFromWsFile } = await import("../channels/manager");
    const r = reconcileFromWsFile(WF_ROOT, workspaceConfigFile(getCurrentWorkspace()), makeChannelHandler());
    console.log(`channels connected: ${r.connected.length}, kept: ${r.kept.length}（${r.connected.join("、") || "-"}）`);
  } catch (e) { console.error("[channels]", e); }
}

export async function saveChannels(req: Request): Promise<Response> {
  const { channels } = await req.json();
  if (!Array.isArray(channels)) return Response.json({ error: "channels 数组必填" }, { status: 400 });
  for (const c of channels) {
    const type = c.type ?? "wecom"; // 缺 type = 旧 UI/桌面壳写的企微频道（dist 里旧面板不带 type，兼容）
    if (type !== "wecom" && type !== "mock") return Response.json({ error: `不支持的频道类型 ${type}` }, { status: 400 });
    if (!c.name || !c.role) return Response.json({ error: "每条频道需 name/role" }, { status: 400 });
    if (type === "wecom" && !c.botId) return Response.json({ error: "wecom 频道需 botId" }, { status: 400 });
  }
  const f = workspaceConfigFile(getCurrentWorkspace());
  const ws = (() => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return {}; } })();
  const prev: any[] = Array.isArray(ws.channels) ? ws.channels : Array.isArray(ws.wecomChannels) ? ws.wecomChannels : [];
  // H8-b 合并语义：前端回传 masked secret（***xxx）或空值不覆盖真实值（按 name 继承盘上原值/secretEnv）；
  // 显式新明文覆盖；secretEnv 通道只落 env 变量名，secret 不落盘。mock 频道无凭据，不走合并。
  const next: any[] = [];
  for (const c of channels) {
    const type = c.type ?? "wecom";
    const old = prev.find((p) => p.name === String(c.name));
    const base: any = { type, name: String(c.name), role: String(c.role), enabled: c.enabled !== false };
    if (type === "wecom") {
      const merged = mergeChannelSecret({ secret: c.secret, secretEnv: c.secretEnv }, old ? { secret: old.secret, secretEnv: old.secretEnv } : undefined);
      if (!merged.ok) return Response.json({ error: `频道 ${c.name}：${merged.reason}` }, { status: 400 });
      base.botId = String(c.botId);
      if (c.wsUrl) base.wsUrl = String(c.wsUrl);
      Object.assign(base, merged.fields);
    }
    next.push(base);
  }
  // CU-2 #2 一次性迁移：保存后新格式 channels[] 生效，旧 wecomChannels 键移除（读取侧双读，回滚旧代码仍可用）
  ws.channels = next;
  delete ws.wecomChannels;
  writeFileSync(f, `${JSON.stringify(ws, null, 2)}\n`);
  // 频道会话与频道配置同步——保存频道即建/刷新 convs.json 侧的频道会话（UI 会话页按频道分组立即可见）
  for (const c of next) if (c.enabled !== false) upsertChannelConv(c.name, c.role, getCurrentWorkspace());
  const { reconcileFromWsFile } = await import("../channels/manager");
  // CU-2 #3：保存不再全断全连——delta 对比后只重连新增/变更的频道，未变频道连接原样保持
  const r = reconcileFromWsFile(WF_ROOT, f, makeChannelHandler());
  return Response.json({ ok: true, ...r });
}

// CU-2 #4：单频道启停——只动这一条配置，delta reconcile 保证其它频道连接不受影响。
// 立即生效（写盘 + 重连），不等整体保存；未保存过的新频道 404（先保存再启停）。
export async function toggleChannel(req: Request): Promise<Response> {
  const { name, enabled } = await req.json();
  if (!name || typeof enabled !== "boolean") return Response.json({ error: "name 与 enabled(boolean) 必填" }, { status: 400 });
  const f = workspaceConfigFile(getCurrentWorkspace());
  const ws = (() => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return {}; } })();
  const list: any[] = Array.isArray(ws.channels) ? ws.channels : Array.isArray(ws.wecomChannels) ? ws.wecomChannels.map((c: any) => ({ ...c, type: c.type ?? "wecom" })) : [];
  const hit = list.find((c) => c.name === String(name));
  if (!hit) return Response.json({ error: `频道 ${name} 不存在（先保存再启停）` }, { status: 404 });
  hit.enabled = enabled;
  ws.channels = list;
  delete ws.wecomChannels; // 顺带完成一次性迁移（与 saveChannels 同一写盘口径）
  writeFileSync(f, `${JSON.stringify(ws, null, 2)}\n`);
  if (enabled) upsertChannelConv(String(name), String(hit.role ?? "assistant"), getCurrentWorkspace());
  const { reconcileFromWsFile } = await import("../channels/manager");
  const r = reconcileFromWsFile(WF_ROOT, f, makeChannelHandler());
  return Response.json({ ok: true, ...r });
}

// F3（任务 2.1）：opts.catchUp/plannedAt 供错过补跑——ExecutionRecord 记录计划触发时间与补跑标记；普通巡检/手动运行不传（plannedAt=本次开始时间），行为不变。
export async function runTask(name: string, opts: { catchUp?: boolean; plannedAt?: string } = {}): Promise<SchedTask & { skipped?: boolean }> {
  if (taskRunning.has(name)) return { ...loadSched()[name], skipped: true };
  taskRunning.add(name);
  const startedAt = new Date();
  const plannedAt = opts.plannedAt ?? startedAt.toISOString();
  try {
  const tasks = loadSched();
  const task = tasks[name];
  if (!task) throw new Error(`未知任务 ${name}`);
  try {
    // 定时任务走 ops/explorer 等只读角色，无工单 → 门控跳过（runRole 的门控只拦写角色）
    const fakeTicket = `sched:${name}`;
    pinWorktree(fakeTicket, join(WF_ROOT, "projects", getCurrentWorkspace(), "repo"));
    await runRole(fakeTicket, task.role);
    const key = `${fakeTicket}:${task.role}`;
    const session = sessions.get(key)!;
    if (session.agent.state.isStreaming) await session.waitForIdle(); // 复用会话时上轮可能仍在流
    const memReinject = await memoryReinjectPrefix(key); // G4：续会话/压缩后补注记忆（非 dirty 返回空串）
    await withAgentSlot(session.agent.state.model.provider, () => { watchArm(key); return runPromptSafe(key, session, `${memReinject}${task.prompt}`); }, key); // 每轮武装：复用会话的定时任务轮也有僵死兜底
    const reply = lastReplyOf.get(key) ?? "";
    task.lastRun = { at: new Date().toISOString(), reply: reply.slice(0, 2000), ok: reply.length > 0 };
    task.history = [{ at: task.lastRun.at, ok: task.lastRun.ok, reply: reply.slice(0, 800), ...(opts.catchUp ? { catchUp: true } : {}) }, ...(task.history ?? [])].slice(0, 10);
    if (task.once) task.enabled = false; // 一次性任务：跑完即停。此前复盘任务靠 cron "0 0 1 1 *" 触发——全年只在 1 月 1 日命中
    tasks[name] = task; saveSched(tasks);
    // F3：ExecutionRecord 追加落盘（schedule-history.jsonl 一行一记录；落盘失败只记日志不阻断）
    appendExecRecord({ task: name, plannedAt, startedAt: startedAt.toISOString(), endedAt: new Date().toISOString(), ok: task.lastRun.ok, catchUp: opts.catchUp === true });
    // 企微通知——有 webhook 才发，失败不阻塞；目标经 notify 配置解析（settings 优先/env 兑底，总开关可关）
    const hook = resolveWecomWebhook(AGENT_DIR, process.env.WECOM_WEBHOOK);
    if (hook) fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ msgtype: "text", text: { content: `【${name}】\n${reply.slice(0, 800)}` } }) }).catch(() => {});
    return task;
  } catch (e) {
    // F2-1：失败可见——历史落 ok:false + 企微告警。此前只在成功路径落 history/发通知，
    // 坏任务（模型报错/会话建立失败）静默无痕，直到人去翻内核日志才发现定时任务早已连续失败。
    const msg = ((e as Error)?.message ?? String(e)).slice(0, 800);
    const at = new Date().toISOString();
    try {
      const cur = loadSched(); // 重新 load：不用外层快照整包覆盖（并发改动丢字段，同 finishArtifact 的坑）
      if (cur[name]) {
        cur[name].lastRun = { at, reply: `执行失败：${msg}`.slice(0, 2000), ok: false };
        cur[name].history = [{ at, ok: false, reply: `执行失败：${msg}`, ...(opts.catchUp ? { catchUp: true } : {}) }, ...(cur[name].history ?? [])].slice(0, 10);
        saveSched(cur);
      }
      appendExecRecord({ task: name, plannedAt, startedAt: startedAt.toISOString(), endedAt: new Date().toISOString(), ok: false, error: msg.slice(0, 300), catchUp: opts.catchUp === true });
    } catch (se) { console.error(`[sched:${name}] 失败历史落盘失败:`, (se as Error).message); }
    const hook = resolveWecomWebhook(AGENT_DIR, process.env.WECOM_WEBHOOK);
    if (hook) fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ msgtype: "text", text: { content: `[pi-agent] 定时任务【${name}】执行失败：${msg.slice(0, 500)}` } }) }).catch(() => {});
    console.error(`[sched:${name}] 执行失败：${msg}`);
    throw e;
  }
  } finally { taskRunning.delete(name); }
}

let schedTimer: ReturnType<typeof setInterval> | null = null;
export function startScheduler(intervalMs = 60_000) {
  if (schedTimer) return;
  // F3（任务 2.1）：内核启动错过补跑——「上次应触发点已过」的启用任务补一次（每任务最多一次，防风暴；once 从未运行过的也在此兑现）。
  // fire-and-forget：补跑是补量动作，失败只记日志，不阻断调度器启动。
  void reconcileMissedTasks({ run: runTask }).catch((e) => console.error(`[scheduler] 错过补跑失败：${(e as Error)?.message ?? e}`));
  schedTimer = setInterval(() => {
    // F1-1：loadSched 内部 JSON.parse，坏 schedule.json 直接 throw 在定时器回调里 = uncaught 崩内核。
    // 记日志跳过本轮，下轮重试；修复文件后自动恢复。
    let tasks: Record<string, SchedTask>;
    try { tasks = loadSched(); }
    catch (e) { console.error(`[scheduler] schedule.json 读取/解析失败，跳过本轮巡检：${(e as Error)?.message ?? e}`); return; }
    const now = new Date();
    for (const [name, t] of Object.entries(tasks)) {
      if (isDue(t, now)) runTask(name).catch((e) => console.error(`[sched:${name}]`, e.message));
    }
  }, intervalMs);
}
export function stopSchedulerForTest(): void { if (schedTimer) { clearInterval(schedTimer); schedTimer = null; } }
