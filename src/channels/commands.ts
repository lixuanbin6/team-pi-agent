// commands.ts — CU-3 #2：频道斜杠指令体系（/new /help /status + 「日志」前缀收编为指令）。
// 借鉴 WaPi commands.ts：进站消息入口处拦截，命中即回复并 return（不进模型会话，不计入历史）。
// 纯逻辑（无 IO）+ 可注入时钟的限频器，单测直接覆盖。未知指令回复提示并拦截（防打错字被当 prompt 烧 token）。
import type { InboundMessage } from "./types";

export type ChannelCommand = "new" | "help" | "status" | "log" | "unknown";

export interface CommandMatch {
  command: ChannelCommand;
  /** log：「日志」后的查询串；unknown：原始指令名（用于提示） */
  arg?: string;
}

/** 进站文本 → 指令匹配。null = 普通消息（直进模型会话）。匹配在 @剥离 之后（群聊 @bot /new 也能命中）。 */
export function matchCommand(text: string): CommandMatch | null {
  const t = text.trim();
  if (!t) return null;
  if (t.startsWith("日志")) return { command: "log", arg: t.slice(2).trim() }; // 「日志」前缀收编：既有路由语义原样保留
  const m = /^\/([a-z]+)(\s+([\s\S]*))?$/i.exec(t);
  if (!m) return null;
  const name = m[1].toLowerCase();
  if (name === "new") return { command: "new" };
  if (name === "help") return { command: "help" };
  if (name === "status") return { command: "status" };
  return { command: "unknown", arg: m[1] };
}

export const HELP_TEXT = [
  "指令清单：",
  "/new — 重置本会话（开新对话线，历史归档不删除）",
  "/status — 查看当前工单与阶段、会话忙碌/排队状态",
  "/help — 本清单",
  "日志 <关键字|traceId> — 查询运行日志（任意机器人可用）",
  "其余消息直接发送给当前角色处理。",
].join("\n");

/**
 * 指令限频（CU-3 排重限频）：同一 chat 同一指令在窗口内只生效一次。
 * 为什么：/new 连点会连环重建会话线；/status 刷屏无意义。窗口内重复指令静默忽略（不回复，防轰炸）。
 */
export function createCommandThrottle(opts?: { windowMs?: number; now?: () => number }) {
  const windowMs = opts?.windowMs ?? 3_000;
  const now = opts?.now ?? Date.now;
  const last = new Map<string, number>();
  return {
    /** true = 放行（并记录本次）；false = 窗口内重复，静默忽略 */
    should(chatId: string, command: ChannelCommand): boolean {
      const k = `${chatId}:${command}`;
      const t = now();
      if (t - (last.get(k) ?? -Infinity) < windowMs) return false;
      last.set(k, t);
      return true;
    },
  };
}

/** /new 的会话重置决策（纯函数）：流式中的会话切线不打断（对齐 POST /conversations/new 语义），空闲才销毁 */
export function planNewLine(sessionStreaming: boolean): { newSeq: "increment"; disposeSession: boolean } {
  return { newSeq: "increment", disposeSession: !sessionStreaming };
}

/** /status 的回复文案（纯函数，数据来自 state/会话表，注入进来便于单测） */
export function statusReply(opts: { channelName: string; ticket?: { id: string; stage: string; alias?: string; owner?: string }; roleName: string; busy: boolean; queued: number }): string {
  const t = opts.ticket;
  if (!t) return `【${opts.channelName}】本会话尚未关联工单。直接发消息即对话；/help 查看指令清单。`;
  const lines = [
    `【${opts.channelName}】📋 ${t.id}${t.alias ? `「${t.alias}」` : ""}`,
    `阶段：${t.stage}${t.owner ? ` · owner：${t.owner}` : ""}`,
    `角色：${opts.roleName}（${opts.busy ? "处理中" : "空闲"}${opts.queued ? `，排队 ${opts.queued} 条` : ""}）`,
  ];
  return lines.join("\n");
}

/** 未知指令的提示文案 */
export const unknownCommandReply = (name: string): string => `未知指令 /${name}。/help 查看指令清单（其余以 / 开头的消息不会发给模型）。`;

/** 指令是否需要进历史（help/status/new 均不进：它们不产生模型回合；log 走既有路径照常落历史） */
export const commandEntersHistory = (c: ChannelCommand): boolean => c === "log";
