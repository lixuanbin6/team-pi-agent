// auto-compact.ts — kernel 侧发送前压缩（批次 4 双轨压缩之 kernel 轨）
//
// 移植 Wa-PiAgent shouldCompactBeforeSend 双条件谓词（TODO-CONTEXT-COMPACT 对标实现）：
// ① 上下文占用 > 0.8 × contextWindow；
// ② pi-ai clampMaxTokensToContext 后输出预算 < 8192（「几乎无法作答」才压缩）。
//
// 为什么条件②改口径：pi-ai 1.8 请求层（simple-options.js buildBaseOptions）发请求前会用
// clampMaxTokensToContext 把 max_tokens 钳进「窗口 - 占用 - 安全余量」内，used + 钳制后预算
// 永不越窗、不再溢出（400）——旧的「输入 + 标称输出越界」判据失效。真正需要先压缩腾空间的
// 信号是：钳制后几乎没有输出空间。
//
// 为什么引擎轨（compaction-overrides.ts）之外还要 kernel 轨：引擎阈值判定同样基于 chars/3.5
// 估算，CJK 低估 ~4 倍（中文 ~1 tok/字 vs 估算 ~0.29）——长中文会话引擎可能永不触发而上游
// 已在窗口边缘。kernel 侧用 CJK 加权估算取 max(引擎口径, 本估算) 兜底，在 session.prompt
// 发送前主动触发引擎 compact（in-process 直调 AgentSession.compact()，等 promise 即压缩完成）。
//
// 触发的 compact() 是 pi 的手动入口 → 引擎事件 reason 标 "manual"；引擎自主触发标 "threshold"
// （两轨阈值已对齐，谁先触发都只压一次——水位降下来另一轨自然不再判定达标）。
import type { AgentSession } from "@earendil-works/pi-coding-agent";

/** 条件①：占用超窗口比例阈值 */
export const AUTO_COMPACT_USAGE_RATIO = 0.8;
/** 条件②：钳制后输出预算低于该值视为「几乎无法作答」 */
export const MIN_USABLE_OUTPUT_TOKENS = 8192;

// ---- 逐式复刻 pi-ai 1.8 dist/api/simple-options.js 的 clampMaxTokensToContext（常量同源核对过） ----
const CONTEXT_SAFETY_TOKENS = 4096;
const CONTEXT_SAFETY_RATIO = 0.15;
const MIN_OUTPUT_WITH_RATIO_MARGIN = 32768;

export function clampedRequestMaxTokens(
  usedTokens: number,
  contextWindow: number,
  declaredMaxTokens: number,
): number {
  if (contextWindow <= 0) return Math.max(1, declaredMaxTokens);
  const margin = Math.max(CONTEXT_SAFETY_TOKENS, Math.ceil(usedTokens * CONTEXT_SAFETY_RATIO));
  let room = contextWindow - usedTokens - margin;
  if (room < MIN_OUTPUT_WITH_RATIO_MARGIN) {
    room = Math.min(MIN_OUTPUT_WITH_RATIO_MARGIN, contextWindow - usedTokens - CONTEXT_SAFETY_TOKENS);
  }
  return Math.min(declaredMaxTokens, Math.max(1, room));
}

/**
 * 发送前是否需要先压缩。
 * @param usedTokens 当前上下文占用（token）
 * @param contextWindow 模型上下文窗口（token）
 * @param maxOutputTokens 本次请求标称最大输出；未知/非法时条件②跳过
 */
export function shouldCompactBeforeSend(
  usedTokens: number,
  contextWindow: number,
  maxOutputTokens?: number,
): boolean {
  if (contextWindow <= 0) return false;
  if (usedTokens > contextWindow * AUTO_COMPACT_USAGE_RATIO) return true;
  if (typeof maxOutputTokens === "number" && maxOutputTokens > 0) {
    const clamped = clampedRequestMaxTokens(usedTokens, contextWindow, maxOutputTokens);
    if (clamped < Math.min(maxOutputTokens, MIN_USABLE_OUTPUT_TOKENS)) return true;
  }
  return false;
}

// ---- CJK 加权上下文估算（精简移植 Wa-PiAgent context-estimate.ts） ----
// pi 估算口径 chars/3.5 对 CJK 低估 ~4 倍。本估算把 CJK 码点按 4 字符当量计（÷4 后 ≈1 tok/字），
// 仅供 kernel 轨「发送前是否需要压缩」的保守判断，不参与持久化或展示。
const CHARS_PER_TOKEN = 4;
const ESTIMATED_IMAGE_CHARS = 4800;

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x2e80 && cp <= 0x2eff) || (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0x3130 && cp <= 0x318f) ||
    (cp >= 0x31c0 && cp <= 0x31ef) || (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xffef) || (cp >= 0x20000 && cp <= 0x2a6df)
  );
}

function charWeighted(text: string): number {
  let weight = 0;
  for (const ch of text) weight += isCjkCodePoint(ch.codePointAt(0) ?? 0) ? 4 : 1;
  return weight;
}

/** 内容块（string | blocks）的加权字符当量：text 加权、image 固定当量（与 pi ESTIMATED_IMAGE_CHARS 对齐） */
function contentChars(content: unknown): number {
  if (typeof content === "string") return charWeighted(content);
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const b of content as any[]) {
    if (b?.type === "text" && typeof b.text === "string") chars += charWeighted(b.text);
    else if (b?.type === "image") chars += ESTIMATED_IMAGE_CHARS;
  }
  return chars;
}

/** 单条消息估算，分角色口径对齐 pi compaction.estimateTokens：assistant 计 text+thinking+toolCall(name+args) */
export function estimateMessageTokensCjk(message: any): number {
  if (!message || typeof message !== "object") return 0;
  if (message.role === "system") return 0; // system prompt（工具 schema 等）不在对话投影里，两轨口径一致不含
  if (message.role === "user" || message.role === "toolResult") {
    return Math.ceil(contentChars(message.content) / CHARS_PER_TOKEN);
  }
  if (message.role === "assistant" && Array.isArray(message.content)) {
    let chars = 0;
    for (const b of message.content) {
      if (b?.type === "text" && typeof b.text === "string") chars += charWeighted(b.text);
      else if (b?.type === "thinking" && typeof b.thinking === "string") chars += charWeighted(b.thinking);
      else if (b?.type === "toolCall") chars += String(b.name ?? "").length + safeJsonLen(b.arguments);
    }
    return Math.ceil(chars / CHARS_PER_TOKEN);
  }
  return 0;
}

function safeJsonLen(v: unknown): number {
  try { return JSON.stringify(v ?? {})?.length ?? 0; } catch { return 0; }
}

/** 会话投影消息的 CJK 加权 token 估算 */
export function estimateContextTokensCjk(messages: any[]): number {
  let sum = 0;
  for (const m of messages ?? []) sum += estimateMessageTokensCjk(m);
  return sum;
}

// ---- 压缩时间戳记录（供排障：/history 与日志比对压缩点） ----
export interface CompactionRecord { at: string; reason: string; tokensBefore?: number; aborted?: boolean; errorMessage?: string }
export const compactionLog = new Map<string, CompactionRecord>();

/**
 * 发送前压缩检查（kernel 轨唯一入口；所有 session.prompt 调用点在其前 await）。
 * 水位 = max(引擎实时口径 getContextUsage().tokens, CJK 加权估算)；引擎 tokens 为 null（压缩边界后
 * 无新回复）时回退估算。达标则调引擎 compact()（in-process，await 返回即 compaction_end 落盘）。
 * 任何失败只记日志继续发送——压缩是为发送服务的，不能反过来卡死发送。
 */
export async function maybeCompactBeforeSend(key: string, session: AgentSession): Promise<void> {
  try {
    if (session.agent.state.isStreaming) return; // busy 防并发（调用方本应在 idle 路径，双保险）
    const model = session.agent.state.model as any;
    const contextWindow = Number(model?.contextWindow ?? 0);
    if (!(contextWindow > 0)) return;
    const cu = session.getContextUsage?.();
    const engineUsed = Math.max(0, Number(cu?.tokens ?? 0) || 0);
    const messages = session.sessionManager.buildSessionContext().messages as any[];
    const cjkEstimate = messages.length ? estimateContextTokensCjk(messages) : 0;
    const used = Math.max(engineUsed, cjkEstimate);
    if (used <= 0) return;
    const declaredMax = Number(model?.maxTokens ?? 0) || undefined;
    if (!shouldCompactBeforeSend(used, contextWindow, declaredMax)) return;
    console.log(`[auto-compact] ${key} 发送前压缩：used=${used}（引擎=${engineUsed}，CJK估算=${cjkEstimate}，${((used / contextWindow) * 100).toFixed(1)}%）window=${contextWindow} maxOut=${model?.maxTokens ?? "?"} 阈值=${(AUTO_COMPACT_USAGE_RATIO * 100).toFixed(0)}%`);
    await session.compact();
    compactionLog.set(key, { at: new Date().toISOString(), reason: "kernel-before-send", tokensBefore: used });
    console.log(`[auto-compact] ${key} 发送前压缩完成`);
  } catch (err) {
    console.error(`[auto-compact] ${key} 压缩失败（继续发送）:`, err);
  }
}

/** 引擎事件侧记录（compaction_start/end，在 agent.ts 的 subscribe 里接线） */
export function recordCompactionEvent(key: string, ev: { type: string; reason?: string; result?: any; aborted?: boolean; errorMessage?: string }): CompactionRecord | undefined {
  if (ev.type === "compaction_start") {
    console.log(`[compact] ${key} start reason=${ev.reason}`);
    return undefined;
  }
  if (ev.type === "compaction_end") {
    const rec: CompactionRecord = {
      at: new Date().toISOString(), reason: ev.reason ?? "?", tokensBefore: ev.result?.tokensBefore,
      aborted: ev.aborted, errorMessage: ev.errorMessage,
    };
    compactionLog.set(key, rec);
    console.log(`[compact] ${key} end reason=${rec.reason} aborted=${rec.aborted} tokensBefore=${rec.tokensBefore ?? "-"} errMsg=${rec.errorMessage ?? "-"}`);
    return rec;
  }
  return undefined;
}
