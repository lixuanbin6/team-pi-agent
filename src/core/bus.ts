// bus.ts — SSE 事件总线（对齐 Hermes：工具调用/阶段推进实时可见）
// 内存广播，无历史回放——刷新页面丢旧事件可接受，UI 有 /state 兜底；v7-O1 结构事件旁路落 JSONL 台账
import { logEvent, cleanOldEvents } from "./events";
import { AsyncLocalStorage } from "node:async_hooks";
export type Listener = (data: string) => void;
const listeners = new Set<Listener>();
let cleaned = false;

// ---------- 请求 id（rid）----------
// 一条用户消息会触发一长串帧（模型输出、工具调用、done），这些帧由内核深处的代码发出，
// 那里并不知道「自己属于哪个 HTTP 请求」。排查时要把它们和入口请求对上，就需要一个贯穿整条
// 调用链的标识。
//
// 用 AsyncLocalStorage 而不是模块级变量：模块级变量在并发（AGENT_MAX_CONCURRENT=4）下会互相覆盖，
// 也就是在「排查串台」的地方自己制造串台。AsyncLocalStorage 沿 await 链自动传播，并发互不可见，
// 且不需要改任何函数签名（实测：经过 setTimeout、then/finally 链、外部注册的事件回调都还在）。
//
// 如实为空的情况：不是所有帧都属于某个 HTTP 请求。定时任务、企微消息、排队消息下队由上一轮的
// 结束触发——它们没有 rid，帧里也就【没有】rid 字段（不是 null）。这些帧靠 key（会话）归并。
const ridStore = new AsyncLocalStorage<string>();
let ridSeq = 0;

export const REQUEST_ID_HEADER = "x-request-id";

/** 客户端自带的 id 只在形态合规时沿用（防日志注入：不收换行、超长、怪字符） */
export function normalizeRequestId(incoming: string | null | undefined): string | null {
  if (!incoming) return null;
  return /^[A-Za-z0-9_.-]{1,64}$/.test(incoming) ? incoming : null;
}

/** 生成服务端 id：自增序号便于人眼排序，随机后缀防内核重启后撞号 */
export function newRequestId(): string {
  ridSeq += 1;
  return `r${ridSeq}-${Math.random().toString(36).slice(2, 6)}`;
}

/** 在某个请求 id 的上下文里执行 fn：期间发出的所有帧都带上 rid */
export function runWithRequestId<T>(rid: string, fn: () => T): T {
  return ridStore.run(rid, fn);
}

/** 当前上下文的请求 id；不在任何请求上下文里 → null */
export function currentRequestId(): string | null {
  return ridStore.getStore() ?? null;
}

export const emit = (event: object) => {
  const rid = currentRequestId();
  const ev = rid ? { rid, ...(event as Record<string, unknown>) } : event;
  logEvent(ev as Record<string, unknown>);
  if (!cleaned) { cleaned = true; cleanOldEvents(); }
  const frame = `data: ${JSON.stringify(ev)}\n\n`;
  for (const l of listeners) l(frame);
};

export function subscribe(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export { listeners };
