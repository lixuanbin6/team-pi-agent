// audit.tsx — TEAM-DEPLOY A2 前端：审计日志尾读面板（GET /audit?tail=200，append-only 只读）。
// 表格：时间 / 操作者 / 动作 / 对象 / 明细；服务端已按新→旧排序，原样渲染。顶栏「审计」按钮入口。
import { useEffect, useState } from "react";
import { api } from "../api";

export interface AuditEntry { ts: string; operator: string; action: string; object: string; detail?: string }

export function AuditModal({ onClose, onError }: { onClose: () => void; onError?: (m: string) => void }) {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const load = () => {
    setLoading(true);
    api<{ entries: AuditEntry[] }>("/audit?tail=200")
      .then((d) => setEntries(d.entries ?? []))
      .catch((e: any) => { onError?.(String(e?.message ?? e)); setEntries([]); })
      .finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="modal audit-modal" role="dialog" aria-label="审计日志">
      <div className="modal-head"><strong>审计日志（操作留痕 · 新→旧，尾读 200 条）</strong><button className="modal-x" aria-label="关闭" onClick={onClose}>×</button></div>
      {loading && <p className="audit-status">⟳ 加载中…</p>}
      {!loading && entries && !entries.length && <p className="audit-status">暂无审计记录</p>}
      {!loading && entries && entries.length > 0 && <div className="audit-scroll">
        <table className="audit-table">
          <thead><tr><th>时间</th><th>操作者</th><th>动作</th><th>对象</th><th>明细</th></tr></thead>
          <tbody>
            {entries.map((e, i) => <tr key={i}>
              <td className="audit-ts" title={new Date(e.ts).toLocaleString()}>{new Date(e.ts).toLocaleString()}</td>
              <td><code className="audit-op">{e.operator}</code></td>
              <td><code className={`audit-act ${e.action.endsWith(".fail") ? "fail" : ""}`}>{e.action}</code></td>
              <td className="audit-obj">{e.object}</td>
              <td className="audit-detail">{e.detail ?? ""}</td>
            </tr>)}
          </tbody>
        </table>
      </div>}
    </div>
  </div>;
}
