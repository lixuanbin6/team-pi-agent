// reply-stream.ts — CU-3 #1：回复增量流式 + 节流（对齐 WaPi STREAM_THROTTLE_MS 模式）。
// 纯逻辑（时钟/句柄可注入）：不 import SDK、不碰网络。节流语义 = 每 500ms 最多发一次【累积全文】
// （企微 replyStream 同 streamId 全量替换，发累积全文而非差量）；终态由 finish 收尾，
// 被动通道超窗/失败自动落主动 sendMessage 兑底（实现方负责，本模块只做节流编排）。
import type { ChannelAdapter, ChannelStreamHandle, InboundMessage } from "./types";
import { chunkByBytes, CHANNEL_TEXT_CHUNK_BYTES } from "./chunk";

/** 流式节流窗（WaPi STREAM_THROTTLE_MS 同值）；TEAM_PI_STREAM_THROTTLE_MS 可调 */
export const STREAM_THROTTLE_MS = Number(process.env.TEAM_PI_STREAM_THROTTLE_MS ?? 500);
/** 企微被动回复时效窗：超过后被动通道（replyStream 带 req_id）大概率失败——直接走主动通道 */
export const PASSIVE_WINDOW_MS = Number(process.env.TEAM_PI_STREAM_WINDOW_MS ?? 120_000);
/** 补发片双灭（被动+主动首试均失败）后的主动通道重试退避（ms）；批次 1 任务 2.7 */
export const CHUNK_RETRY_BACKOFF_MS = Number(process.env.TEAM_PI_CHUNK_RETRY_BACKOFF_MS ?? 300);
/** 流式正文单片上限（CU-3 #4 分片：对齐 chunk.ts CHANNEL_TEXT_CHUNK_BYTES；保留旧导出名向后兼容） */
export const STREAM_TEXT_LIMIT = CHANNEL_TEXT_CHUNK_BYTES;

/** 节流判定器（纯逻辑，时钟可注入）：累积长度相对上次发送的增长 + 距上次发送的间隔，双条件才算该发 */
export function createStreamThrottle(opts?: { throttleMs?: number; now?: () => number }) {
  const throttleMs = Math.max(50, opts?.throttleMs ?? STREAM_THROTTLE_MS);
  const now = opts?.now ?? Date.now;
  let sentLen = 0;
  let lastFlushAt = 0;
  return {
    /** 有新内容且距上次发送 ≥ throttleMs（首帧立即发） */
    shouldFlush(totalLen: number): boolean {
      if (totalLen <= sentLen) return false;
      return lastFlushAt === 0 || now() - lastFlushAt >= throttleMs;
    },
    markFlushed(totalLen: number): void {
      sentLen = Math.max(sentLen, totalLen);
      lastFlushAt = now();
    },
    /** 终态后复位（同一 throttle 不复用，防御性保留） */
    reset(): void { sentLen = 0; lastFlushAt = 0; },
    get sentLength(): number { return sentLen; },
  };
}

/** 补发片 partial 信息：首片已发但部分后续片双灭丢失时随 stop 结果返回（供上层/日志判断缺口；不改变 via 语义） */
export interface ReplyStreamPartial {
  /** 首片是否已发（finish 成功即 true；首片未发走 via=failed 路径，不带 partial） */
  firstChunkSent: boolean;
  /** 丢失片序号（1-based，含首片计数：2=第一张补发片） */
  lostChunks: number[];
  /** 终态分片总数 */
  total: number;
}

export interface ReplyStreamStopResult {
  via: "passive" | "push" | "failed";
  error?: string;
  /** 丢失片清单：仅在首片已发且存在双灭丢失片时返回；此时 via 保持 finish 原值——绝不因补发失败变 failed
   *  （failed 会触发调用方 replyChunks 全量重发，与已送达的首片重复）；缺口由 partial 带出供上层/日志判断 */
  partial?: ReplyStreamPartial;
}

export interface ReplyStreamSession {
  /** 节流循环已在后台跑；回合结束时必须 stop（终态全文从 lastReplyOf 取，比增量累积更权威） */
  stop(finalText: string): Promise<ReplyStreamStopResult>;
}

/**
 * 订阅会话事件驱动一次流式回复：text_delta 累积，节流循环发累积全文，stop 收尾。
 * 返回 null = 渠道不支持流式（走原整段回复路径）。
 * 注意：仅订阅，不调用 session.prompt——发送仍是 handler 主流程（runPromptSafe），这里只是旁路观察。
 */
export function startReplyStream(
  adapter: ChannelAdapter,
  msg: InboundMessage,
  session: { subscribe(cb: (e: any) => void): unknown },
  opts?: { retryBackoffMs?: number; sleep?: (ms: number) => Promise<void> }, // 任务 2.7：重试退避与时间源可注入（测试零等待）
): ReplyStreamSession | null {
  const start = adapter.replyStreamStart;
  if (!start) return null;
  const handle: ChannelStreamHandle | null = start.call(adapter, msg);
  if (!handle) return null;
  let acc = "";
  let done = false;
  let sending = false;
  let stopped = false;
  let unsub: unknown;
  try { unsub = session.subscribe((e: any) => { if (!stopped && e?.type === "message_update" && e.assistantMessageEvent?.type === "text_delta" && e.assistantMessageEvent.delta) acc += String(e.assistantMessageEvent.delta); }); } catch { /* 订阅失败 = 无流式 */ }
  // CU-3 #4：stop 分片补发的文本通道——被动优先（窗内），失败/超窗落主动 pushMessage（与 handler 的 reply 兑底同语义）
  const streamStartAt = Date.now();
  const sendChunkText = async (t: string): Promise<void> => {
    if (!passiveWindowExpired(streamStartAt)) {
      try { return await adapter.replyText(msg, t); } catch { /* 被动失败 → 落主动 */ }
    }
    return await adapter.pushMessage(msg.chatId, t);
  };
  const throttle = createStreamThrottle();
  const retryBackoffMs = Math.max(0, opts?.retryBackoffMs ?? CHUNK_RETRY_BACKOFF_MS);
  const sleep = opts?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timer = setInterval(() => {
    if (done || sending || !throttle.shouldFlush(acc.length)) return;
    sending = true;
    const snap = chunkByBytes(acc)[0] ?? ""; // 首片预览（≤上限、码点/📎行安全边界）：同 streamId 全量替换，超限部分由 stop 分片补发，不重复发送同一段
    Promise.resolve(handle.update(snap)).catch(() => { done = true; }) // 发送失败即停更（finish 时统一兜底）
      .finally(() => { throttle.markFlushed(snap.length); sending = false; });
  }, STREAM_THROTTLE_MS);
  return {
    async stop(finalText: string) {
      if (done) return { via: "failed" as const, error: "流式发送已中断" };
      done = true;
      clearInterval(timer);
      stopped = true;
      try { if (typeof unsub === "function") unsub(); } catch {}
      // CU-3 #4（批次 1 任务 1.1）：终态不再截断——首片经 finish 收尾（同 streamId 全量替换），
      // 超限的后续片按序经文本通道补发；单片失败不阻塞后续片（记日志）。
      // finish 失败时后续片一律不发（首片未送达，补发会乱序，且 handler 会走 replyChunks 全量兑底）——避免重复发送同一段。
      const chunks = chunkByBytes(finalText || acc || "（无回复）");
      try {
        const via = await handle.finish(chunks[0] ?? "（无回复）");
        // 任务 2.7：补发片被动+主动双灭 → 主动通道短退避后重试一次；仍失败记「第 i/n 片丢失」并写入 partial。
        // 首片已发即不算 failed（failed 会触发调用方全量重发，与已送达内容重复）——缺失片经 partial 带出。
        const lostChunks: number[] = [];
        for (let i = 1; i < chunks.length; i++) {
          try { await sendChunkText(chunks[i]); }
          catch {
            try {
              if (retryBackoffMs > 0) await sleep(retryBackoffMs);
              await adapter.pushMessage(msg.chatId, chunks[i]);
            } catch (e: any) {
              lostChunks.push(i + 1); // 1-based 片序（1=首片）
              console.error(`[reply-stream] 第 ${i + 1}/${chunks.length} 片丢失：补发被动+主动+重试均失败（首片已发，整体不算 failed，见 partial）：${String(e?.message ?? e).slice(0, 200)}`);
            }
          }
        }
        if (lostChunks.length > 0) return { ...via, partial: { firstChunkSent: true, lostChunks, total: chunks.length } }; // 展开 finish 结果（{via,error?}），追加 partial
        return via;
      }
      catch (e: any) { return { via: "failed" as const, error: e?.message ?? String(e) }; }
    },
  };
}

/** 一次性能判定（纯函数）：被动通道是否已超窗（超窗=主动通道直发，省一次注定失败的被动尝试） */
export const passiveWindowExpired = (msgAt: number, now: number = Date.now()): boolean => now - msgAt > PASSIVE_WINDOW_MS;
