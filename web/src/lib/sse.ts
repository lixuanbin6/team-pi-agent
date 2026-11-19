// sse.ts — v8-P1 全局 SSE 单例：App 挂载即连，Chat/Board 共吃（此前 EventSource 只挂 Chat，Board 听不到 done/plan）
import { base } from "../api";

type SseHandler = (d: any) => void;
const handlers = new Set<SseHandler>();
const downHandlers = new Set<(down: boolean) => void>();
let es: EventSource | null = null;
let isDown = false;

function connect() {
  if (es) return;
  es = new EventSource(base + "/events");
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
export function onSSE(h: SseHandler): () => void { handlers.add(h); return () => handlers.delete(h); }
export function onSseDown(h: (down: boolean) => void): () => void { downHandlers.add(h); return () => downHandlers.delete(h); }
