// context-handoff.ts — 「上下文压缩交接稿」识别与回合标记（纯逻辑，无 IO）。
//
// 背景（2026-12-18 企微日志机器人事故）：billion-context 插件在模型请求里注入「nudge」让模型压缩历史；模型没有调用
// compress 工具，而是把交接稿当普通回复写了出来——形如
//   m00001–m00061 企微消息误判为业务问题(已消耗)
//   - User said (m00008): "…"
//   - Open objectives: … (m00194)
// 渠道层把每条带文本的 assistant 消息都当「给用户的回复」：交接稿被原样发到企微、落进瘦历史、还被当成答复制进记忆。
// 这里是唯一判定处：命中即「不是给用户的回复」——不记 lastReplyOf、不落历史、不进流式预览；渠道改发一条明确提示。
//
// 判定 = 区间头 + 第二证据（宁漏勿误伤）：
//   区间头：开头 3 行内有一行形如 `m00001–m00061 <标题>`（交接稿每个压缩块的固定首行）；
//   第二证据：带 `Open objectives:`（协议要求未完成目标必须保留），或消息引用 `(m00008)` 出现 ≥ 2 处。
// 正常回复即使引用了区间/消息编号，不以区间头开头就不拦。

/** 区间头行：起止消息号 + 标题 */
const RANGE_LINE = /^m\d{5}\s*[–—-]\s*m\d{5}\s+\S/m;
/** 消息引用：(m00008) */
const MSG_REF = /[（(]\s*m\d{5}\s*[）)]/g;
/** 未完成目标段（交接稿协议的必备段） */
const OPEN_OBJECTIVES = /Open objectives\s*[:：]/;

export function isContextHandoffText(text: unknown): boolean {
  const t = typeof text === "string" ? text : "";
  if (!t.trim()) return false;
  const head = t.trimStart().split(/\r?\n/).slice(0, 3).join("\n");
  if (!RANGE_LINE.test(head)) return false;
  return OPEN_OBJECTIVES.test(t) || (t.match(MSG_REF) ?? []).length >= 2;
}

/**
 * 流式前缀判定：已到达的文本是否还可能是交接稿的开头。
 * 区间头的任意前缀（m / m00001 / m00001–m0006 / m00001–m00061 ␠…）→ true（继续暂存，等更多字符或 message_end）；
 * 其余 → false（立刻按正常回复放行）。三支分别以 $ 收尾：`m12345 是订单号` 这类普通回复不会被判成前缀。
 */
const RANGE_PREFIX = [/^m\d{0,5}$/, /^m\d{5}\s?[–—-]?\s?m?\d{0,5}$/, /^m\d{5}\s*[–—-]\s*m\d{5}(\s|$)/];
export function couldBeContextHandoff(text: string): boolean {
  const t = text.trimStart();
  return t === "" || RANGE_PREFIX.some((re) => re.test(t));
}

/** 回合内出现过交接稿的会话键：本轮没有面向用户的回复时，渠道据此把「（无回复）」换成说得清的提示 */
const handoffKeys = new Set<string>();
export const noteContextHandoff = (key: string): void => { handoffKeys.add(key); };
export const clearContextHandoff = (key: string): void => { handoffKeys.delete(key); };
export const hasContextHandoff = (key: string): boolean => handoffKeys.has(key);

export const CONTEXT_HANDOFF_NOTICE = "⚠ 本轮没有生成回复：模型把「上下文压缩交接稿」当成了回复（已拦截，未发出）。请把问题重发一次。";

/** 本轮回复取值：有回复用回复；没有则按是否出现过交接稿给提示（默认沿用「（无回复）」） */
export function replyOrNotice(reply: string | undefined, key: string): string {
  return reply ?? (hasContextHandoff(key) ? CONTEXT_HANDOFF_NOTICE : "（无回复）");
}
