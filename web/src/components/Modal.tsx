// Modal.tsx — P1-b 通用弹层：overlay 点击关闭 + Esc 关闭 + 声明式 children（替代 innerHTML 拼接，收窄 XSS 面）
// U2 防丢输入：lock=true 时点遮罩不关（ESC 仍关）——含输入框的弹层（ProjectModal 等）一律传 true
import { useEffect, type ReactNode } from "react";

export function Modal({ title, onClose, children, lock = false, className }: { title: string; onClose: () => void; children: ReactNode; lock?: boolean; className?: string }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget && !lock) onClose(); }}>
    <div className={`modal${className ? ` ${className}` : ""}`}>
      <div className="modal-head"><strong>{title}</strong><button className="modal-x" aria-label="关闭" onClick={onClose}>×</button></div>
      {children}
    </div>
  </div>;
}
