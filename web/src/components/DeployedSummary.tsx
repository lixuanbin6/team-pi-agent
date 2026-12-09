// DeployedSummary.tsx — FE-BE P3：deployed 确认后关联票状态汇总弹窗（POST /advance 响应带 relatedSummary[]）。
// 软提示不硬门：展示各消费端前端票的阶段/verdict/契约打标，人看完自行决定是否跟进。
import type { RelatedSummary } from "../model";
import { STAGE_NAME } from "../lib";

export function DeployedSummaryModal({ id, summary, onClose }: { id: string; summary: RelatedSummary[]; onClose: () => void }) {
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="modal" role="dialog" aria-label="关联票状态汇总" style={{ maxWidth: 620, width: "min(92vw, 620px)" }}>
      <div className="modal-head" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
        <strong>{id} 已部署 · 关联票状态汇总（软提示）</strong>
        <button className="modal-x" aria-label="关闭" onClick={onClose}>×</button>
      </div>
      <p style={{ fontSize: 12, color: "var(--text-3)", margin: "0 0 6px" }}>契约锚票已上线；以下关联前端票的就绪状态仅作提醒（后端 deployed 对前端显示「就绪」，不硬门）。</p>
      <table className="relsum-table">
        <thead><tr><th>工单</th><th>项目</th><th>阶段</th><th>契约</th><th>审查结论</th></tr></thead>
        <tbody>
          {summary.map((r) => <tr key={r.id}>
            <td className="relsum-id">{r.id}{r.alias ? <span style={{ color: "var(--text-3)" }}> · {r.alias}</span> : ""}</td>
            <td>{r.project ?? "-"}</td>
            <td>{STAGE_NAME[r.stage] ?? r.stage}</td>
            <td>{r.contractStale ? <span className="contract-stale-badge">⚠️ 契约已更新</span> : <span style={{ color: "var(--text-4)" }}>—</span>}</td>
            <td>{r.verdict ? <span className={`verdict-badge ${r.verdict === "PASS" ? "pass" : r.verdict === "FAIL" ? "fail" : "doc"}`}>{r.verdict}</span> : <span style={{ color: "var(--text-4)" }}>—</span>}</td>
          </tr>)}
          {!summary.length && <tr><td colSpan={5} style={{ color: "var(--text-4)" }}>无关联票</td></tr>}
        </tbody>
      </table>
      <div className="confirm-btns" style={{ marginTop: 12 }}>
        <button className="confirm-ok" onClick={onClose}>知道了</button>
      </div>
    </div>
  </div>;
}
