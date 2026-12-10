// PinSuggest.tsx — FE-BE P2.3 pin 智能拆票 UI：需求描述 → LLM 建议卡（后端 1 + 前端 N）→ 人编辑确认 → 批量建票。
// 两段协议：POST /pin {describe} → suggestOnly 建议（不建票）；POST /pin {confirm:true, suggestion} → 批量建票 +
// related[] 星型互联指向后端契约锚。云效子项号由人工创建后回填各票 id（id 必填校验在确认前做，后端再强校验一道）。
import { useMemo, useState } from "react";
import { api } from "../api";
import { useConfigStore } from "../stores/config";

export interface PinTicketSuggestion { id: string; project: string; alias?: string; brief?: string; consumers?: string[] }
export interface PinSuggestion { type: "backend" | "frontend" | "fullstack"; backend?: PinTicketSuggestion | null; frontends: PinTicketSuggestion[]; reason?: string }

export function PinSuggestModal({ onClose, onCreated, onError }: {
  onClose: () => void;
  onCreated: (r: { created: string[]; anchor: string | null }) => void;
  onError: (m: string, level?: "info" | "warn" | "error") => void;
}) {
  const ws = useConfigStore((s) => s.ws); // 项目清单（project kind）供 suggestion 行下拉；类型权威校验在后端 normalizePinSuggestion
  const projects = ws.list.filter((w) => w.kind === "project").map((w) => w.name);
  const [describe, setDescribe] = useState("");
  const [sug, setSug] = useState<PinSuggestion | null>(null);
  const [suggestError, setSuggestError] = useState("");
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState("");
  // 建议卡可编辑态：id（云效子项号人工回填）/ project / alias
  const draft = useMemo(() => sug, [sug]);

  const suggest = async () => {
    if (busy) return;
    if (!describe.trim()) { setSuggestError("请先粘贴需求描述（云效需求正文或一句话概述）"); return; }
    setBusy(true); setSuggestError(""); setHint("");
    try {
      const r = await api<{ suggestOnly: boolean; suggestion: PinSuggestion | null; error?: string; hint?: string }>("/pin", { describe: describe.trim() });
      if (r.error && !r.suggestion) { setSuggestError(`建议生成失败：${r.error}`); return; }
      if (!r.suggestion) { setSuggestError(r.error ?? "未能生成拆票建议——换个更具体的描述再试"); return; }
      setSug(r.suggestion);
      setHint(r.hint ?? "");
    } catch (e: any) { setSuggestError(String(e?.message ?? e)); }
    finally { setBusy(false); }
  };

  const patch = (role: "backend" | "frontend", i: number, p: Partial<PinTicketSuggestion>) => {
    setSug((s) => {
      if (!s) return s;
      if (role === "backend") return { ...s, backend: s.backend ? { ...s.backend, ...p } : s.backend };
      return { ...s, frontends: s.frontends.map((f, k) => (k === i ? { ...f, ...p } : f)) };
    });
  };
  const removeFrontend = (i: number) => setSug((s) => (s ? { ...s, frontends: s.frontends.filter((_, k) => k !== i) } : s));
  const addFrontend = () => setSug((s) => (s ? { ...s, frontends: [...s.frontends, { id: "", project: projects[0] ?? "" }] } : s));

  const confirm = async () => {
    if (!draft || busy) return;
    const missing = [draft.backend && !draft.backend.id.trim() ? "后端票缺云效子项号" : "", ...draft.frontends.map((f, i) => (!f.id.trim() ? `前端票 ${i + 1} 缺云效子项号` : ""))].filter(Boolean);
    if (missing.length) { setSuggestError(missing.join("；")); return; }
    setBusy(true); setSuggestError("");
    try {
      const r = await api<{ ok: boolean; created: string[]; anchor: string | null }>("/pin", { confirm: true, suggestion: draft });
      onError(`已建 ${r.created.length} 张票${r.anchor ? `（契约锚 ${r.anchor}，related 星型互联）` : ""}`, "info");
      onCreated({ created: r.created, anchor: r.anchor });
    } catch (e: any) { setSuggestError(String(e?.message ?? e)); }
    finally { setBusy(false); }
  };

  const projectOptions = (current: string) => [current, ...projects.filter((p) => p !== current)].filter(Boolean);

  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="modal pin-modal" role="dialog" aria-label="智能拆票">
      <div className="modal-head"><strong>智能拆票（LLM 建议 · 人工一键确认）</strong><button className="modal-x" aria-label="关闭" onClick={onClose}>×</button></div>
      <label className="pin-describe-label"><span style={{ display: "block", fontSize: 12, color: "var(--text-3)", marginBottom: 5 }}>需求描述（云效需求正文 / 一句话概述）</span>
        <textarea className="pin-describe" aria-label="需求描述" value={describe} placeholder="粘贴需求正文或概述要做什么——按需求涉及端自动拆：后端 1 张（契约锚）+ 每个前端仓 1 张"
          onChange={(e) => setDescribe(e.target.value)} />
      </label>
      <div style={{ display: "flex", gap: 8, margin: "8px 0 4px" }}>
        <button className="primary" disabled={busy || !describe.trim()} onClick={suggest}>{busy ? "分析中…" : sug ? "重新生成建议" : "获取拆票建议"}</button>
        {sug && <button disabled={busy} onClick={addFrontend}>+ 加一张前端票</button>}
      </div>
      {suggestError && <p className="pin-error" role="alert">{suggestError}</p>}
      {sug && <div>
        <div className="pin-sug-list" aria-label="拆票建议">
          {sug.backend && <div className="pin-sug-row">
            <span className="pin-tag backend">后端 · 契约锚</span>
            <input aria-label="后端票云效子项号" placeholder="云效子项号（人工创建后回填）" value={sug.backend.id} onChange={(e) => patch("backend", 0, { id: e.target.value })} />
            <input aria-label="后端票别名" placeholder="一句话概括（≤20字）" value={sug.backend.alias ?? ""} onChange={(e) => patch("backend", 0, { alias: e.target.value })} />
            <select aria-label="后端票项目" value={sug.backend.project} onChange={(e) => patch("backend", 0, { project: e.target.value })}>
              {projectOptions(sug.backend.project).map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
            {sug.backend.brief && <span className="pin-brief">{sug.backend.brief}</span>}
            {!!sug.backend.consumers?.length && <span className="pin-brief" title="消费端：哪些前端项目消费本票契约（确认后随票落盘）">→ 消费端：{sug.backend.consumers.join("、")}</span>}
          </div>}
          {sug.frontends.map((f, i) => <div className="pin-sug-row" key={i}>
            <span className="pin-tag">前端 {i + 1}</span>
            <input aria-label={`前端票 ${i + 1} 云效子项号`} placeholder="云效子项号（人工创建后回填）" value={f.id} onChange={(e) => patch("frontend", i, { id: e.target.value })} />
            <input aria-label={`前端票 ${i + 1} 别名`} placeholder="一句话概括（≤20字）" value={f.alias ?? ""} onChange={(e) => patch("frontend", i, { alias: e.target.value })} />
            <select aria-label={`前端票 ${i + 1} 项目`} value={f.project} onChange={(e) => patch("frontend", i, { project: e.target.value })}>
              {projectOptions(f.project).map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
            {f.brief && <span className="pin-brief">{f.brief}</span>}
            <button className="mcp-kv-del" aria-label={`移除前端票 ${i + 1}`} title="移除这张前端票" onClick={() => removeFrontend(i)}>×</button>
          </div>)}
          {!sug.backend && !sug.frontends.length && <p className="pin-hint">建议为空</p>}
        </div>
        {sug.reason && <p className="pin-reason">拆分理由：{sug.reason}</p>}
        {hint && <p className="pin-hint">{hint}</p>}
        <div className="confirm-btns" style={{ marginTop: 12 }}>
          <button className="confirm-cancel" onClick={onClose}>取消</button>
          <button className="confirm-ok" disabled={busy} onClick={confirm}>{busy ? "建票中…" : `确认建票（${(sug.backend ? 1 : 0) + sug.frontends.length} 张，互联契约锚）`}</button>
        </div>
      </div>}
    </div>
  </div>;
}
