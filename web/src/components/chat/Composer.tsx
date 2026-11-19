// v8-P4 Composer：输入区（ctx 用量/图片粘贴/模型与思考级别/停止/发送）
import { uiPrompt } from "../../ui";
import { api } from "../../api";
import type { Provider, ModelGroup } from "../../ui";
import type { Ticket } from "../../model";

export interface ComposerProps {
  message: string;
  setMessage: (v: string) => void;
  send: () => void;
  busy: boolean;
  ticket?: Ticket;
  imgPreview: string;
  setImgPreview: (v: string) => void;
  ctxUsage: { tokens: number | null; contextWindow: number; percent: number | null } | null;
  curModel: (ModelGroup["models"][number] & { provider: string }) | undefined;
  activeModel: string;
  modelRef: string;
  setModelRef: (v: string) => void;
  thinking: string;
  setThinking: (v: string) => void;
  groups: ModelGroup[];
  role: string;
  curSeq: number;
  onError: (m: string) => void;
  stop: () => void;
  onCtxRefresh: () => void;
}

export function Composer(p: ComposerProps) {
  const editCtx = async () => {
    if (!p.curModel) return;
    const prov0 = p.activeModel?.split("/")[0] || p.curModel.provider;
    if (!prov0) return;
    const v = await uiPrompt(`编辑 ${p.activeModel} 上下文长度（tokens）`, String(p.curModel.contextWindow ?? ""));
    if (v === null) return;
    try {
      const pv = await api<Provider[]>("/providers");
      const pr = pv.find((x) => x.name === prov0);
      if (!pr) throw new Error("内置供应商由 pi 注册表定义");
      await api("/providers", { name: prov0, baseUrl: pr.baseUrl, api: pr.api, models: pr.models.map((x) => x.id === p.curModel!.id ? { ...x, contextWindow: Number(v) || undefined } : x) });
      window.dispatchEvent(new Event("pi:refresh"));
      p.onCtxRefresh();
    } catch (e: any) { p.onError(e.message); }
  };
  const cw = p.ctxUsage?.contextWindow || p.curModel?.contextWindow || 0;
  const used = p.ctxUsage?.tokens ?? 0;
  let ctxNode: React.ReactNode;
  if (!cw) {
    ctxNode = <span className="ctx-usage" title="发送首条消息后显示用量；点击预设模型上下文长度" style={{ cursor: "pointer" }} onClick={editCtx}>ctx 待统计</span>;
  } else {
    const pct = Math.min(100, (used / cw) * 100);
    const tier = pct > 80 ? " danger" : pct > 60 ? " warn" : "";
    const fmt = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : `${(n / 1000).toFixed(1)}k`;
    ctxNode = <span className={`ctx-usage${tier}`} title={pct > 85 ? "上下文接近上限——建议点「+ 新对话」开新时间线（上下文重置）" : "点击编辑上下文长度"} style={{ cursor: "pointer" }} onClick={editCtx}>{fmt(used)} / {fmt(cw)} · 剩余 {fmt(cw - used)}</span>;
  }
  return <div className="composer"><div className="composer-card">
    <div className="input-top-bar">
      {ctxNode}
      <span className="context-bar"><i className={(() => {
        const pct = p.ctxUsage?.percent ?? 0;
        return pct > 80 ? "danger" : pct > 60 ? "warn" : "";
      })()} style={{ width: `${Math.min(100, p.ctxUsage?.percent ?? 0)}%` }}/></span>
    </div>
    <textarea disabled={!p.ticket} value={p.message} onChange={(e) => p.setMessage(e.target.value)}
      onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); p.send(); } }}
      onPaste={(e) => {
        const items = Array.from(e.clipboardData?.items ?? []);
        const img = items.find((i) => i.type.startsWith("image/"));
        if (img) {
          e.preventDefault();
          const f = img.getAsFile();
          if (!f) return;
          const rd = new FileReader();
          rd.onload = () => p.setImgPreview(String(rd.result));
          rd.readAsDataURL(f);
        }
      }}
      placeholder="输入消息... (Enter 发送，Shift+Enter 换行，可粘贴图片)" rows={1}/>
    {p.imgPreview && <div className="img-preview"><img src={p.imgPreview} alt="粘贴的图片预览"/><button aria-label="移除图片" onClick={() => p.setImgPreview("")}>×</button></div>}
    <div className="composer-tools">
      <select aria-label="模型" value={p.modelRef} onChange={(e) => {
        p.setModelRef(e.target.value);
        localStorage.setItem("pi:model", e.target.value);
        const g2 = p.groups.flatMap((x) => x.models.map((m) => ({ ...m, provider: x.provider }))).find((m) => `${m.provider}/${m.id}` === e.target.value);
        const lv = g2?.levels ?? ["high"];
        p.setThinking(lv.includes("high") ? "high" : lv[lv.length - 1]);
      }} className="think-select">
        {p.groups.map((g) => <optgroup key={g.provider} label={g.provider}>{g.models.map((m) => <option key={m.id} value={`${g.provider}/${m.id}`}>{m.name}</option>)}</optgroup>)}
      </select>
      <select aria-label="思考级别" value={p.thinking} onChange={(e) => p.setThinking(e.target.value)} className="think-select">
        {(p.curModel?.levels ?? ["high"]).map((x) => <option key={x} value={x}>{x === "off" ? "思考关" : x}</option>)}
      </select>
      {p.busy && <button className="stop-btn" onClick={p.stop}>停止</button>}
      <button className="send-btn" disabled={!p.ticket || (!p.message.trim() && !p.imgPreview)} onClick={p.send} aria-label={p.busy ? "插话排队" : "发送"} title={p.busy ? "插话：本轮完成后自动送达" : "发送（Enter）"}>{p.busy ? "⇥" : "↑"}</button>
    </div>
  </div></div>;
}
