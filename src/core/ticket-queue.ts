// ticket-queue.ts — 会话内 pending 消息队列（Hermes 消息队列卡片的内核侧）（自 core/agent.ts 拆出，PLAN-v12 E 组工程收尾）
// busy 时插话入队，idle 后按序发出；UI 通过 /queue 查看/上移/删除。
// 依赖边界：会话表经 createTicketQueue 显式注入（不 import agent.ts，防成环）；历史落库走 history.ts，
// 发送前压缩走 auto-compact.ts，计划卡状态走 plan-card.ts，pending WAL 读写全走 wal-log.ts（按会话串行 + 原子写）。
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { ATTACH_DIR, WF_ROOT } from "./paths";
import { appendHist } from "./history";
import { maybeCompactBeforeSend } from "./auto-compact";
import { walAppend as walLogAppend, walRemove as walLogRemove, walClear as walLogClear, walList, walFileName } from "../wal-log";

export interface QueuedMsg { id: string; text: string; image?: string }
export const toImages = (image?: string) => image ? [{ type: "image" as const, data: image.replace(/^data:\w+\/\w+;base64,/, ""), mimeType: image.startsWith("data:image/png") ? "image/png" : "image/jpeg" }] : undefined;
// 粘贴图落盘桥接：data URI → attachments/<yyyymmdd>/<hhmmss>-<rand>.<ext>。
// 为什么：①角色提示词要求视觉分析走 zai_vision_call（入参是本地路径/URL，收不了 base64）②模型侧 image content 之外，
// 路径让工具通道也能拿到同一张图。返回 null = 落盘失败（不阻塞主通道，模型侧 image 仍发）。

// ---------- CU-3 #3：频道图片接收——魔数嗅探 + 落盘（对齐 Web 端粘贴图双通道模式 saveAttachment）----------
/** 图片魔数嗅探：png / jpeg / gif / webp。非图片返回 null（落盘前拒绝，不信任扩展名） */
export function sniffImageMime(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { mime: "image/png", ext: "png" };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return { mime: "image/gif", ext: "gif" };
  if (buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WEBP") return { mime: "image/webp", ext: "webp" };
  return null;
}

/** 频道图片落盘：attachments/<yyyymmdd>/<hhmmss>-<rand>.<ext>（与 saveAttachment 同目录规则）。
 * 返回 null = 非图片或落盘失败（不阻塞主流程：模型侧 image content 照发） */
export function saveImageAttachment(buf: Buffer): string | null {
  const sniff = sniffImageMime(buf);
  if (!sniff) return null;
  try {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const day = d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
    const name = `${pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}.${sniff.ext}`;
    const dir = join(ATTACH_DIR, day);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, name);
    writeFileSync(target, buf);
    return target;
  } catch { return null; }
}

export function saveAttachment(image?: string): string | null {
  if (!image) return null;
  try {
    const ext = image.startsWith("data:image/png") ? "png" : image.startsWith("data:image/gif") ? "gif" : image.startsWith("data:image/webp") ? "webp" : "jpg";
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const day = d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
    const name = `${pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
    const dir = join(ATTACH_DIR, day);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, name);
    writeFileSync(target, Buffer.from(image.replace(/^data:\w+\/\w+;base64,/, ""), "base64"));
    return target;
  } catch { return null; }
}

// ---------- 空闲会话回收活性表（drainQueue 每次交付刷新；reapIdleSessions 在 agent.ts 读）----------
export const lastActiveAt = new Map<string, number>();

const PENDING_DIR = join(WF_ROOT, "pending");

export function createTicketQueue(deps: { sessions: Map<string, AgentSession> }) {
  const { sessions } = deps;
  const queues = new Map<string, QueuedMsg[]>();
  const draining = new Set<string>();
  // ---------- 队列三段语义（对齐 Wa 2026-11-18）：停止=中断当前轮且队列暂停不续跑；立即=steerImmediate 单入口；清空=唯一下队入口 ----------
  const pausedDrains = new Set<string>();
  function pendingQueue(key: string): QueuedMsg[] { if (!queues.has(key)) queues.set(key, []); return queues.get(key)!; }
  const pauseQueue = (key: string) => { pausedDrains.add(key); }; // POST /stop 调
  const resumeQueue = (key: string) => { pausedDrains.delete(key); }; // POST /queue/run 调
  const isQueuePaused = (key: string) => pausedDrains.has(key);
  // drain 进行中（含交付间隙：shift 后、prompt/置流式前的 await 窗口）——换线忙碌判定要并入这个状态，
  // 否则窗口内入站消息会触发 openNewLine dispose 掉 drainQueue 手里的旧 session，排队消息静默丢失（2026-12-19 审查 A）。
  const isDraining = (key: string) => draining.has(key);
  // ---------- pending WAL：排队消息落盘（对齐 Wa pending-messages，防 kernel 重启静默丢消息）----------
  // 只覆盖「排队等待」窗口：交付（appendHist 进历史）即删——历史已有文本，不自动重发防双回复。
  // WAL 读写全部走 wal-log.ts（按会话串行 + 原子写）。此前 walAppend 用 append、walRemove 用独立的读改写，
  // 两者交错时已确认的条目会复活、新入队的会丢（Wa 12-01 同根因事故，见 wal-log.test.ts 对照组）。
  const pendingFileOf = (key: string) => join(PENDING_DIR, walFileName(key));
  function walAppend(key: string, entry: QueuedMsg) { void walLogAppend(PENDING_DIR, key, { ...entry, key }); }
  function walRemove(key: string, id: string) { void walLogRemove(PENDING_DIR, key, id); }

  // 队列卡「移除」与 steer 摘除共用：内存 + WAL 同步删
  function removeQueued(key: string, id: string) {
    const q = pendingQueue(key);
    const i = q.findIndex((x) => x.id === id);
    if (i >= 0) q.splice(i, 1);
    walRemove(key, id);
  }
  // 「清空」=唯一下队入口：内存 + WAL 整文件清（对齐 Wa：同步清 pending WAL）
  function clearQueued(key: string) {
    queues.set(key, []);
    void walLogClear(PENDING_DIR, key);
  }
  // kernel 启动回灌：pending/*.jsonl → queues Map（Wa：进程重启后由 agent-manager 自动重投，同语义）
  function restorePendingFromWal() {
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
  function drainQueue(key: string, session: AgentSession) {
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
        // 排队消息下队 = 新回合：活跃计划跨回合存活（规格 §5.3，旧「不复用上一张计划」已废弃）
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
  function enqueueQueued(key: string, text: string, image?: string) {
    const entry: QueuedMsg = { id: `q${Date.now()}${Math.random().toString(36).slice(2, 6)}`, text, image };
    pendingQueue(key).push(entry);
    walAppend(key, entry);
    return entry.id;
  }
  return { pendingQueue, pauseQueue, resumeQueue, isQueuePaused, isDraining, removeQueued, clearQueued, restorePendingFromWal, drainQueue, enqueueQueued };
}
export type TicketQueue = ReturnType<typeof createTicketQueue>;
