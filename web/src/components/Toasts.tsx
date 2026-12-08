// Toasts.tsx — U1 右下通知堆叠：info 4s / error 30s 自动消失；error 点击展开=保留（收起重新计 30s）
// 任务3：notify 默认级别从 error 改 info——普通操作提示不再是红色；error 也不再常驻（30s 后自动消失）
import { useState } from "react";
import type { Toast, ToastAction, ToastLevel } from "../lib";

let toastSeq = 0;
const timers = new Map<number, ReturnType<typeof setTimeout>>(); // 自动消失定时器（error 展开期间暂停）
export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const arm = (id: number, level: ToastLevel) => {
    clearTimeout(timers.get(id));
    timers.set(id, setTimeout(() => setToasts((ts) => ts.filter((t) => t.id !== id)), level === "error" ? 30000 : 4000));
  };
  const notify = (text: string, level: ToastLevel = "info", action?: ToastAction) => {
    const id = ++toastSeq;
    setToasts((ts) => [...ts.slice(-4), { id, level, text, expanded: false, action }]); // ponytail: 最多同屏 5 条，再多覆盖最旧
    arm(id, level); // info/warn 4s、error 30s 自动消失；error 展开时暂停（见 toggle）
  };
  const dismiss = (id: number) => { clearTimeout(timers.get(id)); timers.delete(id); setToasts((ts) => ts.filter((t) => t.id !== id)); };
  const toggle = (id: number) => setToasts((ts) => ts.map((t) => {
    if (t.id !== id) return t;
    if (t.level === "error") { t.expanded ? arm(id, t.level) : clearTimeout(timers.get(id)); } // 展开=保留；收起=重新 30s
    return { ...t, expanded: !t.expanded };
  }));
  return { toasts, notify, dismiss, toggle };
}
export function Toasts({ toasts, dismiss, toggle }: { toasts: Toast[]; dismiss: (id: number) => void; toggle: (id: number) => void }) {
  return <div className="toast-stack">{toasts.map((t) => <div key={t.id} className={`toast ${t.level}${t.expanded ? " expanded" : ""}`} onClick={() => toggle(t.id)}>
    <span className="toast-text">{t.text}</span>{t.action && <button className="toast-act" onClick={(e) => { e.stopPropagation(); t.action!.run(); dismiss(t.id); }}>{t.action.label}</button>}<button className="toast-x" aria-label="关闭" onClick={(e) => { e.stopPropagation(); dismiss(t.id); }}>×</button>
  </div>)}</div>;
}
