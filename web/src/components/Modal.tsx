// Modal.tsx — P1-b 通用弹层：overlay 点击关闭 + Esc 关闭 + 声明式 children（替代 innerHTML 拼接，收窄 XSS 面）
import { useEffect, type ReactNode } from "react";

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="modal">
      <div className="modal-head"><strong>{title}</strong><button className="modal-x" aria-label="关闭" onClick={onClose}>×</button></div>
      {children}
    </div>
  </div>;
}
