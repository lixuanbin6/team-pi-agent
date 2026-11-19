// bus.ts — SSE 事件总线（对齐 Hermes：工具调用/阶段推进实时可见）
// 内存广播，无历史回放——刷新页面丢旧事件可接受，UI 有 /state 兜底；v7-O1 结构事件旁路落 JSONL 台账
import { logEvent, cleanOldEvents } from "./events";
export type Listener = (data: string) => void;
const listeners = new Set<Listener>();
let cleaned = false;

export const emit = (event: object) => {
  logEvent(event as Record<string, unknown>);
  if (!cleaned) { cleaned = true; cleanOldEvents(); }
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const l of listeners) l(frame);
};

export function subscribe(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export { listeners };
