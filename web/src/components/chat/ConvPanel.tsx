// v8-P4 ConvPanel：会话线侧栏（分组/未读/置顶/回收站/拖宽）——原 Chat.tsx 返回 JSX 迁出
// B 期·切会话问号：会话行「?N」待答角标（跨会话可见哪里在等你拍板）
import { relativeAge } from "../../lib";
import { usePendingAskCounts } from "./usePendingAskCounts";
import type { Conv } from "../../ui";
import type { Ticket } from "../../model";

export interface ConvPanelProps {
  convsReady: boolean;
  convGroups: { id: string; label: string; items: Conv[] }[];
  query: string;
  setQuery: (v: string) => void;
  newConversation: () => void;
  deleteConvGroup: (label: string, items: Conv[]) => void;
  openConv: (c: Conv) => void;
  renameConversation: (c: Conv) => void;
  deleteConv: (c: Conv) => void;
  togglePin: (c: Conv) => void;
  isPinned: (c: Conv) => boolean;
  trash: { file: string; id: string; role: string; seq: number }[];
  restoreConv: (f: string) => void;
  purgeConv: (f: string) => void;
  busyMap: Record<string, boolean>;
  aliasMap: Record<string, string>;
  ticket?: Ticket;
  role: string;
  curSeq: number;
}

export function ConvPanel(p: ConvPanelProps) {
  const askCounts = usePendingAskCounts();
  return <aside className="conv-panel" style={{ width: "var(--conv-w,300px)" }}>
    <div className="conv-head">
      <button className="primary" onClick={p.newConversation}>+ 新对话</button>
      <input aria-label="搜索会话" value={p.query} onChange={(e) => p.setQuery(e.target.value)} placeholder="搜索会话…"/>
    </div>
    <div className="conv-list">
      {!p.convsReady && !p.convGroups.length ? <p className="empty" style={{ padding: 12 }}>加载中…</p>
        : !p.convGroups.length ? <p className="empty" style={{ padding: 12 }}>暂无会话，点上方「+ 新对话」</p>
        : p.convGroups.map((grp, gi) => <details className="conv-group" key={grp.id} open={gi === 0 || grp.items.some((c) => p.ticket?.id === c.id && p.role === c.role && p.curSeq === c.seq)}>
          <summary className="conv-group-head">
            <span className="conv-folder" aria-hidden="true"/>
            <strong>{grp.label}</strong>
            <em>{(() => {
              const u = grp.items.filter((c) => {
                const k = `pi:seen:${c.id}:${c.role}:${c.seq}`;
                const seen = localStorage.getItem(k);
                return (!seen || c.updatedAt > seen) && c.count > 0;
              }).length;
              return u > 0 ? `${u} 未读` : relativeAge(grp.items[0]?.updatedAt);
            })()}</em>
            <button className="conv-group-del" title="删除整组会话（移入回收站）" onClick={(e) => { e.stopPropagation(); p.deleteConvGroup(grp.label, grp.items); }}>✕</button>
          </summary>
          <div className="conv-group-items">
            {grp.items.map((c) => {
              const active = p.ticket?.id === c.id && p.role === c.role && p.curSeq === c.seq;
              const busyNow = p.busyMap[`${c.id}:${c.role}`] || p.busyMap[`${c.id}:${c.role}#${c.seq}`];
              const isNew = (() => {
                const k = `pi:seen:${c.id}:${c.role}:${c.seq}`;
                const seen = localStorage.getItem(k);
                return (!seen || c.updatedAt > seen) && c.count > 0;
              })();
              const pendingAsks = askCounts[c.id] ?? 0;
              return <div className="conv-row" key={`${c.id}:${c.role}:${c.seq}`}>
                {isNew && <u className="new-dot" title="有新回复"/>}
                {busyNow && <u className="busy-dot" title="生成中"/>}
                {pendingAsks > 0 && <u className="ask-dot" title={`${pendingAsks} 项待你确认（提问/批准卡）`}>?{pendingAsks}</u>}
                <button className={active ? "conv-item active" : "conv-item"} onClick={() => p.openConv(c)}
                  onDoubleClick={(e) => { e.stopPropagation(); p.renameConversation(c); }}
                  title={`${c.title ?? `${p.aliasMap[c.id] ?? c.id}${c.seq > 1 ? ` #${c.seq}` : ""}`}（双击重命名）`}>
                  <span className="conv-copy"><strong>{c.title ?? `${p.aliasMap[c.id] ?? c.id}${c.seq > 1 ? ` #${c.seq}` : ""}`}</strong></span>
                  <em className="conv-age">{relativeAge(c.updatedAt)}</em>
                </button>
                <button className="conv-pin" aria-label={`置顶 ${c.id} #${c.seq}`} onClick={() => p.togglePin(c)}>{p.isPinned(c) ? "★" : "☆"}</button>
                <button className="conv-delete" aria-label={`删除 ${c.id} #${c.seq}`} onClick={() => p.deleteConv(c)}>×</button>
              </div>;
            })}
          </div>
        </details>)}
    </div>
    {p.trash.length > 0 && <details className="trash-panel"><summary>✕ 回收站 ({p.trash.length})</summary>
      {p.trash.map((x) => <div className="trash-row" key={x.file}>
        <span>{x.id} · {x.role} #{x.seq}</span>
        <button onClick={() => p.restoreConv(x.file)}>恢复</button>
        <button className="ws-add" title="彻底删除" onClick={() => p.purgeConv(x.file)}>×</button>
      </div>)}
    </details>}
    <div className="conv-resizer" onPointerDown={(e) => {
      const panel = document.querySelector(".conv-panel") as HTMLElement;
      const startX = e.clientX;
      const startW = panel.getBoundingClientRect().width;
      const move = (ev: PointerEvent) => {
        const w = Math.min(560, Math.max(220, startW + ev.clientX - startX));
        panel.style.setProperty("--conv-w", `${w}px`);
        localStorage.setItem("pi:conv-w", String(w));
      };
      const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    }}/>
  </aside>;
}
