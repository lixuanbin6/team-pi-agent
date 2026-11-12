// bus.ts — SSE 事件总线（对齐 Hermes：工具调用/阶段推进实时可见）
// 内存广播，无历史回放——刷新页面丢旧事件可接受，UI 有 /state 兜底
export type Listener = (data: string) => void;
const listeners = new Set<Listener>();

export const emit = (event: object) => {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const l of listeners) l(frame);
};

export function subscribe(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export { listeners };
