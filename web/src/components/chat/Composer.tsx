// v8-P4 Composer：输入区（ctx 用量/图片粘贴/模型与思考级别/停止/发送）
// 第二批任务1：模型下拉搜索化——千项裸 select 改搜索式 combobox（provider/model 全名消歧义、最近使用置顶、键盘可用、过滤后不全量渲染）
import { useEffect, useMemo, useRef, useState } from "react";
import { uiPrompt } from "../../ui";
import { api } from "../../api";
import type { Provider, ModelGroup } from "../../ui";
import type { Ticket } from "../../model";

const RECENT_MODELS_KEY = "pi:recentModels"; // 最近使用的 3 个模型（provider/model 全名）
const MODEL_RENDER_CAP = 80; // 无关键词/命中过多时最多渲染的选项数（千项不全量挂 DOM）

type ModelItem = { value: string; provider: string; id: string; name: string; levels: string[]; reasoning: boolean };
type MenuRow = { kind: "label"; text: string } | { kind: "opt"; item: ModelItem };

function readRecentModels(): string[] {
  try { const v = JSON.parse(localStorage.getItem(RECENT_MODELS_KEY) ?? "[]"); return Array.isArray(v) ? v.filter((x: unknown) => typeof x === "string") : []; } catch { return []; }
}

function rememberModel(value: string) {
  try {
    const cur = readRecentModels();
    localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify([value, ...cur.filter((v) => v !== value)].slice(0, 3)));
  } catch { /* localStorage 不可用就跳过（不影响选择） */ }
}

// 搜索式模型 combobox：搜索框 + 过滤列表；↑↓ 移动、Enter 确认、Esc 关闭；点击外部关闭
function ModelCombobox({ cur, modelRef, groups, onPick }: { cur: { provider: string; id: string; name: string } | undefined; modelRef: string; groups: ModelGroup[]; onPick: (v: string) => void }) {
  const all = useMemo<ModelItem[]>(() => groups.flatMap((g) => g.models.map((m) => ({ value: `${g.provider}/${m.id}`, provider: g.provider, id: m.id, name: m.name, levels: m.levels, reasoning: m.reasoning }))), [groups]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const q = query.trim().toLowerCase();
  const matched = useMemo(() => (q ? all.filter((m) => `${m.provider}/${m.id}`.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)) : all), [all, q]);
  const recentValues = useMemo(() => (open && !q ? readRecentModels().filter((v) => all.some((m) => m.value === v)).slice(0, 3) : []), [all, q, open]);
  const rows = useMemo<MenuRow[]>(() => {
    if (q) return matched.slice(0, MODEL_RENDER_CAP).map((item) => ({ kind: "opt", item }));
    const out: MenuRow[] = [];
    const recentItems = recentValues.map((v) => all.find((m) => m.value === v)!).filter(Boolean);
    if (recentItems.length) { out.push({ kind: "label", text: "最近使用" }); for (const it of recentItems) out.push({ kind: "opt", item: it }); }
    let shown = 0;
    for (const g of groups) { // 无关键词时按 provider 分组渲染（最多 MODEL_RENDER_CAP 项，其余引导搜索）
      if (shown >= MODEL_RENDER_CAP) break;
      const ms = matched.filter((m) => m.provider === g.provider && !recentValues.includes(m.value));
      if (!ms.length) continue;
      out.push({ kind: "label", text: g.provider });
      for (const m of ms) { if (shown >= MODEL_RENDER_CAP) break; out.push({ kind: "opt", item: m }); shown++; }
    }
    return out;
  }, [matched, q, recentValues, all, groups]);
  const optCount = rows.filter((r) => r.kind === "opt").length;

  useEffect(() => { setActive(0); }, [q]); // 关键词变化重置高亮到第一项
  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);
  useEffect(() => { // 高亮项滚入视野（Enter 前看得见选的是什么）
    if (!open) return;
    const el = listRef.current?.querySelector(".model-opt.active");
    el?.scrollIntoView({ block: "nearest" });
  }, [active, open, rows]);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (!rootRef.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const choose = (item: ModelItem) => { rememberModel(item.value); onPick(item.value); setOpen(false); };
  const onInputKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!optCount) return;
      setActive((i) => (i + (e.key === "ArrowDown" ? 1 : optCount - 1)) % optCount); // 循环移动
    } else if (e.key === "Enter") {
      e.preventDefault();
      const row = rows.filter((r) => r.kind === "opt")[active] as { kind: "opt"; item: ModelItem } | undefined;
      if (row) choose(row.item);
    }
  };

  return <div className="model-pick" ref={rootRef}>
    <button type="button" className="model-pick-btn" aria-label="模型" aria-haspopup="listbox" aria-expanded={open}
      title={cur ? `${cur.provider}/${cur.id}` : "选择模型（支持搜索）"}
      onClick={() => { setOpen((o) => !o); setQuery(""); setActive(0); }}>
      {cur ? <><span className="cur-prov">{cur.provider}/</span><span className="cur-name">{cur.name}</span></> : <span className="cur-name">{modelRef || "选择模型"}</span>}
      <span className="caret" aria-hidden="true">{open ? "▴" : "▾"}</span>
    </button>
    {open && <div className="model-pop">
      <input ref={inputRef} className="model-search" placeholder={`搜索 provider / 模型（共 ${all.length} 项）…`} value={query}
        onChange={(e) => setQuery(e.target.value)} onKeyDown={onInputKey} aria-label="搜索模型" role="combobox" aria-controls="model-pick-list"/>
      <div className="model-list" id="model-pick-list" role="listbox" ref={listRef}>
        {!rows.length && <div className="model-none">无匹配模型</div>}
        {rows.map((r, i) => r.kind === "label"
          ? <div className="model-group-label" key={`lbl:${r.text}:${i}`} role="presentation">{r.text}</div>
          : (() => {
              const idx = rows.slice(0, i).filter((x) => x.kind === "opt").length;
              const it = r.item;
              return <div key={it.value} role="option" aria-selected={it.value === modelRef} tabIndex={-1}
                className={`model-opt${idx === active ? " active" : ""}${it.value === modelRef ? " on" : ""}`}
                onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setActive(idx)} onClick={() => choose(it)}>
                <span className="nm" title={`${it.provider}/${it.id}`}>{it.name}{it.reasoning ? " ✦" : ""}</span>
                <span className="full">{it.provider}/{it.id}</span>
                {it.value === modelRef && <span className="tick" aria-hidden="true">✓</span>}
              </div>;
            })())}
      </div>
      <div className="model-cap">{matched.length > optCount ? `共 ${matched.length} 项，仅渲染前 ${optCount} 项——输入关键词缩小范围` : `↑↓ 选择 · Enter 确认 · Esc 关闭 · 共 ${all.length} 项`}</div>
    </div>}
  </div>;
}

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
  const pickModel = (value: string) => {
    p.setModelRef(value);
    localStorage.setItem("pi:model", value);
    const g2 = p.groups.flatMap((x) => x.models.map((m) => ({ ...m, provider: x.provider }))).find((m) => `${m.provider}/${m.id}` === value);
    const lv = g2?.levels ?? ["high"];
    p.setThinking(lv.includes("high") ? "high" : lv[lv.length - 1]);
  };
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
      <ModelCombobox cur={p.curModel} modelRef={p.modelRef} groups={p.groups} onPick={pickModel}/>
      <select aria-label="思考级别" value={p.thinking} onChange={(e) => p.setThinking(e.target.value)} className="think-select">
        {(p.curModel?.levels ?? ["high"]).map((x) => <option key={x} value={x}>{x === "off" ? "思考关" : x}</option>)}
      </select>
      {p.busy && <button className="stop-btn" onClick={p.stop}>停止</button>}
      <button className="send-btn" disabled={!p.ticket || (!p.message.trim() && !p.imgPreview)} onClick={p.send} aria-label={p.busy ? "插话排队" : "发送"} title={p.busy ? "插话：本轮完成后自动送达" : "发送（Enter）"}>{p.busy ? "⇥" : "↑"}</button>
    </div>
  </div></div>;
}
