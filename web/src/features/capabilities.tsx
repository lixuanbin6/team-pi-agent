// capabilities.tsx — G-T1 能力矩阵面板（GET /capabilities 只读）。
// 矩阵：能力 × 读写边界 × 接缝归属 × 授权角色（roles.json 反查）× 护栏说明；
// 未注册但被授权引用的能力标「未登记」——常态化审计视角（谁没登记一眼可见）。
import "./capabilities.css";
import { useEffect, useState } from "react";
import { api } from "../api";

export interface CapabilityRow {
  name: string; registered: boolean; boundary: string | null; seam: string | null;
  guard: string | null; note: string | null; roles: string[];
}
export interface CapabilitiesBody { generatedAt: string; registeredCount: number; unregistered: string[]; capabilities: CapabilityRow[] }

const BOUNDARY_LABEL: Record<string, string> = { read: "只读", write: "写入", "side-effect": "外部动作" };

export function CapabilityMatrixModal({ onClose, onError }: { onClose: () => void; onError?: (m: string) => void }) {
  const [body, setBody] = useState<CapabilitiesBody | null>(null);
  const [loading, setLoading] = useState(false);
  const load = () => {
    setLoading(true);
    api<CapabilitiesBody>("/capabilities")
      .then(setBody)
      .catch((e: any) => { onError?.(String(e?.message ?? e)); setBody({ generatedAt: "", registeredCount: 0, unregistered: [], capabilities: [] }); })
      .finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="modal audit-modal" role="dialog" aria-label="能力矩阵">
      <div className="modal-head">
        <strong>能力矩阵（三方能力 × 边界 × 授权角色 · 只读）</strong>
        {body && <span className="audit-status capability-count">已登记 {body.registeredCount} · 未登记 {body.unregistered.length}</span>}
        <button className="modal-x" aria-label="关闭" onClick={onClose}>×</button>
      </div>
      {loading && <p className="audit-status">⟳ 加载中…</p>}
      {!loading && body && !body.capabilities.length && <p className="audit-status">暂无能力被授权引用</p>}
      {!loading && body && body.capabilities.length > 0 && <div className="audit-scroll">
        <table className="audit-table">
          <thead><tr><th>能力</th><th>边界</th><th>接缝</th><th>授权角色</th><th>护栏</th></tr></thead>
          <tbody>
            {body.capabilities.map((c) => <tr key={c.name} style={c.registered ? undefined : { opacity: 0.55 }}>
              <td><code className="audit-op">{c.name}</code>{!c.registered && <span className="gate-badge" title="被 roles.json 引用但 capabilities.json 未登记——补登记后此提示消失">未登记</span>}</td>
              <td>{c.boundary ? BOUNDARY_LABEL[c.boundary] ?? c.boundary : "—"}</td>
              <td>{c.seam ?? "—"}</td>
              <td>{c.roles.length ? c.roles.join("、") : "—"}</td>
              <td title={c.guard ?? c.note ?? undefined}>{c.guard ?? c.note ?? "—"}</td>
            </tr>)}
          </tbody>
        </table>
      </div>}
      {!loading && body && <p className="audit-status capability-note">授权关系以 roles.json 为唯一真源；边界/护栏元数据声明于规范包 capabilities.json（基线快照 {body.generatedAt ? new Date(body.generatedAt).toLocaleString() : "—"}）</p>}
    </div>
  </div>;
}
