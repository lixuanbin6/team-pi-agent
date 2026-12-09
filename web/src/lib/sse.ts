// sse.ts — v8-P1 全局 SSE 单例：App 挂载即连，Chat/Board 共吃（此前 EventSource 只挂 Chat，Board 听不到 done/plan）
// TEAM-DEPLOY A1：EventSource 无法带 header → token 走 ?token= 查询参数（服务端 resolveOperator 同源解析）；
// 登录成功后 restartSSE() 用新 token 重连。
import { base } from "../api";
import { authToken } from "../stores/auth";

type SseHandler = (d: any) => void;
const handlers = new Set<SseHandler>();
const downHandlers = new Set<(down: boolean) => void>();
let es: EventSource | null = null;
let isDown = false;

function connect() {
  if (es) return;
  const token = authToken();
  es = new EventSource(base + "/events" + (token ? `?token=${encodeURIComponent(token)}` : ""));
  es.onmessage = (ev) => {
    if (isDown) { isDown = false; downHandlers.forEach((h) => h(false)); }
    try { const d = JSON.parse(ev.data); handlers.forEach((h) => h(d)); } catch { /* 坏帧跳过 */ }
  };
  es.onerror = () => {
    es?.close(); es = null;
    if (!isDown) { isDown = true; downHandlers.forEach((h) => h(true)); }
    setTimeout(connect, 3000); // ponytail: 3s 定时重连；C8 断线期间挂横幅
  };
}

export function startSSE(): void { connect(); }
/** 登录态变化后重连（旧连接无 token / 换人）；连接不存在则等同 startSSE */
export function restartSSE(): void { es?.close(); es = null; connect(); }
export function onSSE(h: SseHandler): () => void { handlers.add(h); return () => handlers.delete(h); }
export function onSseDown(h: (down: boolean) => void): () => void { downHandlers.add(h); return () => downHandlers.delete(h); }
