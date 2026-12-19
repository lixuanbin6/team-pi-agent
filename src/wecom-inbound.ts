// wecom-inbound.ts — 企微进站消息的入站预处理（CU-1 #2 排重 / #4 非文本提示限频）。
// 纯逻辑、不 import SDK：frame.body 只按结构读取。单测直接驱动本模块，不连真企微。
import { createHash } from "node:crypto";

/** 进站帧 body 的结构（对齐 @wecom/aibot-node-sdk BaseMessage；宽松读取，缺字段安全降级） */
export interface InboundBody {
  /** 本次回调的唯一性标志（SDK 用于事件排重）；缺失时用内容哈希兜底 */
  msgid?: string;
  /** 会话类型：single 单聊 / group 群聊 */
  chattype?: string;
  /** 群聊会话 id（仅群聊返回） */
  chatid?: string;
  from?: { userid?: string };
  /** 事件产生的时间戳（毫秒） */
  create_time?: number;
  msgtype?: string;
  text?: { content?: string };
  image?: unknown;
  voice?: unknown;
  file?: unknown;
  mixed?: unknown;
  [k: string]: unknown;
}

/** 聊天维度 id：群聊取群 chatid（按群隔离）、单聊取发送人 userid（按人隔离）。取不到返回空串（调用方丢弃）。 */
export function inboundChatId(b: InboundBody): string {
  const id = b.chattype === "group" ? b.chatid : b.from?.userid;
  return typeof id === "string" && id ? id : "";
}

/** 会话隔离维度：群聊按「群内每个人」隔离（群 chatid@发送人 userid），私聊按人（userid）。取不到返回空串 */
export function inboundThreadId(b: InboundBody): string {
  const uid = b.from?.userid;
  if (typeof uid !== "string" || !uid) return "";
  if (b.chattype !== "group") return uid;
  const gid = b.chatid;
  return typeof gid === "string" && gid ? `${gid}@${uid}` : "";
}

/** 进站消息的排重键：优先 SDK msgid；缺失时用 hash(chatId+时间戳+内容) 兜底（重投的相同载荷会同键）。 */
export function inboundMsgId(b: InboundBody, chatId: string): string {
  if (typeof b.msgid === "string" && b.msgid) return b.msgid;
  const content = b.text?.content ?? b.image ?? b.voice ?? b.file ?? b.mixed ?? "";
  const seed = [chatId, String(b.create_time ?? ""), String(b.msgtype ?? ""), typeof content === "string" ? content : JSON.stringify(content)].join("|");
  return `h:${createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
}

export interface DeduperOpts { max?: number; windowMs?: number; now?: () => number }

/**
 * msgId 排重表（CU-1 #2）：LRU 容量上限（默认 200 条）+ 时间窗（默认 10 分钟）。
 * seen(id) === true 表示窗口内已见过 → 重复消息，调用方直接 ack 丢弃（不回复、不进会话）。
 * 命中会刷新 LRU 位次（仍在窗口内的近期消息不会被容量上限挤掉）；过窗即忘（同 id 再次出现视为新消息）。
 */
export function createDeduper(opts?: DeduperOpts) {
  const max = Math.max(1, opts?.max ?? 200);
  const windowMs = opts?.windowMs ?? 10 * 60_000;
  const now = opts?.now ?? Date.now;
  const seenAt = new Map<string, number>(); // Map 迭代序 = 插入序，天然支持 LRU 淘汰
  return {
    seen(id: string): boolean {
      const t = now();
      const at = seenAt.get(id);
      if (at !== undefined) {
        if (t - at <= windowMs) { seenAt.delete(id); seenAt.set(id, at); return true; } // 窗口内重复
        seenAt.delete(id); // 已过窗：视为首次
      }
      seenAt.set(id, t);
      while (seenAt.size > max) { const oldest = seenAt.keys().next().value as string; seenAt.delete(oldest); }
      return false;
    },
    get size(): number { return seenAt.size; },
  };
}

// ---------- CU-3 #3：图片消息提取（image / mixed 图文混排）----------
// 提取只是「找到要下载的图」：下载与 AES 解密在 Adapter（要碰 SDK client），落盘进 core（saveImageAttachment）。
// 这里保持纯逻辑：不 import SDK、不碰网络。
export interface ImageRef { url: string; aeskey?: string }

/** image 消息 → 单图；mixed 图文混排 → 首个图片项。其余（voice/file/video）返回 null（沿用非文本提示） */
export function extractImage(b: InboundBody): ImageRef | null {
  if (b.msgtype === "image") {
    const img = b.image as { url?: unknown; aeskey?: unknown } | undefined;
    if (img && typeof img.url === "string" && img.url) return { url: img.url, ...(typeof img.aeskey === "string" && img.aeskey ? { aeskey: img.aeskey } : {}) };
    return null;
  }
  if (b.msgtype === "mixed") {
    const items = (b.mixed as { msgItem?: unknown } | undefined)?.msgItem;
    if (!Array.isArray(items)) return null;
    for (const it of items) {
      const img = (it as { msgtype?: string; image?: { url?: unknown; aeskey?: unknown } })?.image;
      if (typeof img?.url === "string" && img.url) return { url: img.url, ...(typeof img.aeskey === "string" && img.aeskey ? { aeskey: img.aeskey } : {}) };
    }
    return null;
  }
  return null;
}

/** mixed 图文混排里的文字项（发送方「文字+截图」场景：文字进 prompt，图片走附件通道） */
export function extractMixedText(b: InboundBody): string {
  if (b.msgtype !== "mixed") return "";
  const items = (b.mixed as { msgItem?: unknown } | undefined)?.msgItem;
  if (!Array.isArray(items)) return "";
  return items.map((it) => (it as { msgtype?: string; text?: { content?: string } }))
    .filter((it) => it?.msgtype === "text" && typeof it.text?.content === "string")
    .map((it) => it.text!.content)
    .join("\n")
    .trim();
}

export interface NudgerOpts { windowMs?: number; now?: () => number }

/**
 * 非文本消息提示限频（CU-1 #4）：同一 chat 在窗口内（默认 60s）只提醒一次，防连续发图被提示轰炸。
 */
export function createNudger(opts?: NudgerOpts) {
  const windowMs = opts?.windowMs ?? 60_000;
  const now = opts?.now ?? Date.now;
  const last = new Map<string, number>();
  return {
    /** true = 应该提醒（并记录本次）；false = 窗口内已提醒过，静默 */
    should(chatId: string): boolean {
      const t = now();
      if (t - (last.get(chatId) ?? -Infinity) < windowMs) return false;
      last.set(chatId, t);
      return true;
    },
  };
}
