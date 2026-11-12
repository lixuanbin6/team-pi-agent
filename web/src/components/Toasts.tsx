// Toasts.tsx — U1 右下通知堆叠：info/warn/error 三级，info 4s 自动消失，error 常驻点击展开（Task 4 自 App.tsx 拆出）
import { useState } from "react";
import type { Toast, ToastAction, ToastLevel } from "../lib";

let toastSeq = 0;
export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const notify = (text: string, level: ToastLevel = "error", action?: ToastAction) => {
    const id = ++toastSeq;
    setToasts((ts) => [...ts.slice(-4), { id, level, text, expanded: false, action }]); // ponytail: 最多同屏 5 条，再多覆盖最旧
    if (level !== "error") setTimeout(() => setToasts((ts) => ts.filter((t) => t.id !== id)), 4000);
  };
  const dismiss = (id: number) => setToasts((ts) => ts.filter((t) => t.id !== id));
  const toggle = (id: number) => setToasts((ts) => ts.map((t) => (t.id === id ? { ...t, expanded: !t.expanded } : t)));
  return { toasts, notify, dismiss, toggle };
}
export function Toasts({ toasts, dismiss, toggle }: { toasts: Toast[]; dismiss: (id: number) => void; toggle: (id: number) => void }) {
  return <div className="toast-stack">{toasts.map((t) => <div key={t.id} className={`toast ${t.level}${t.expanded ? " expanded" : ""}`} onClick={() => toggle(t.id)}>
    <span className="toast-text">{t.text}</span>{t.action && <button className="toast-act" onClick={(e) => { e.stopPropagation(); t.action!.run(); dismiss(t.id); }}>{t.action.label}</button>}<button className="toast-x" aria-label="关闭" onClick={(e) => { e.stopPropagation(); dismiss(t.id); }}>×</button>
  </div>)}</div>;
}
