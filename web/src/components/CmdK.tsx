// CmdK.tsx — U3 命令面板（⌘/Ctrl+K）：切页 / 设置分区 / 建票 / 跳工单 / 插件命令（PC-1 4.3）
// ↑↓ 移动 · ↩ 执行 · Esc 关闭；kbd 胶囊提示；输入过滤。与既有 1-4/R 快捷键体系并存（速查卡同步）。
import { useEffect, useMemo, useRef, useState } from "react";
import { NAV, SETTINGS_SECTIONS, type SettingsSection, type Tab } from "../nav";
import { STAGE_NAME } from "../lib";
import { api } from "../api";
import { uiPrompt } from "../ui";
import { getChatCmdRef } from "../lib/chat-cmds";
import type { Stage, Ticket } from "../model";

export type CmdkDeps = {
  tickets: Record<string, Ticket>;
  project: string;
  onGoTab: (t: Tab) => void;
  onGoSettings: (s: SettingsSection) => void;
  onNewTicket: () => void;
  onOpenTicket: (id: string) => void;
};

type CmdItem = {
  key: string;
  label: string;
  hint?: string;       // 右侧 kbd 提示或说明
  group: "切页" | "设置" | "动作" | "工单" | "命令";
  run: () => void;
};

export function cmdItems(deps: CmdkDeps): CmdItem[] {
  const out: CmdItem[] = [];
  for (const n of NAV) out.push({ key: `tab:${n.id}`, label: `前往 · ${n.label}`, hint: n.id === "settings" ? "4" : String(NAV.indexOf(n) + 1), group: "切页", run: () => deps.onGoTab(n.id) });
  for (const s of SETTINGS_SECTIONS) out.push({ key: `sec:${s.id}`, label: `设置 · ${s.label}`, hint: s.desc, group: "设置", run: () => deps.onGoSettings(s.id) });
  out.push({ key: "action:new-ticket", label: "新建工单", hint: "填编号建票", group: "动作", run: () => deps.onNewTicket() });
  const recent = Object.values(deps.tickets)
    .filter((t) => !t.id.startsWith("sched:") && !t.archived && t.id !== "__global__")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 30);
  for (const t of recent) {
    out.push({
      key: `ticket:${t.id}`,
      label: `${t.alias ?? t.id}${t.alias ? `（${t.id}）` : ""}`,
      hint: STAGE_NAME[t.stage as Stage] ?? t.stage,
      group: "工单",
      run: () => deps.onOpenTicket(t.id),
    });
  }
  return out;
}

export function CmdK({ open, onClose, deps }: { open: boolean; onClose: () => void; deps: CmdkDeps }) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const all = useMemo(() => cmdItems(deps), [deps]);
  // PC-1 4.3：插件命令（会话维度）——打开面板时拉一次；无活动会话/拉取失败则不出现该组
  const [extCmds, setExtCmds] = useState<{ name: string; description?: string; hasArgs: boolean }[]>([]);
  useEffect(() => {
    if (!open) return;
    setQ(""); setActive(0); setTimeout(() => inputRef.current?.focus(), 0);
    const ref = getChatCmdRef();
    if (!ref) { setExtCmds([]); return; }
    api<{ commands: { name: string; description?: string; hasArgs: boolean }[] }>(`/commands?id=${encodeURIComponent(ref.id)}&role=${encodeURIComponent(ref.role)}`)
      .then((d) => setExtCmds(d.commands ?? [])).catch(() => setExtCmds([]));
  }, [open]);
  useEffect(() => { setActive(0); }, [q]); // 关键词变化重置高亮
  useEffect(() => { // 高亮项滚入视野
    if (!open) return;
    listRef.current?.querySelector(".cmdk-item.active")?.scrollIntoView({ block: "nearest" });
  }, [active, open, q]);

  const query = q.trim().toLowerCase();
  const shown = useMemo(() => {
    const base: CmdItem[] = [...all];
    for (const c of extCmds) base.push({
      key: `ext:${c.name}`, label: `/${c.name}`, hint: c.description ?? "插件命令", group: "命令",
      run: () => {
        const ref = getChatCmdRef();
        if (!ref) return;
        // 最简参数表单：探测到参数位必填输入，无参直接执行
        const go = (args: string) => api(`/commands/${encodeURIComponent(c.name)}`, { id: ref.id, role: ref.role, args }).catch((e: any) => window.dispatchEvent(new CustomEvent("pi:plugin-notify", { detail: { message: String(e?.message ?? "命令执行失败"), level: "error" } })));
        if (c.hasArgs) void uiPrompt(`/${c.name} 参数（可留空）`, "").then((v) => { if (v === null) return; go(v.trim()); });
        else void go("");
      },
    });
    return query ? base.filter((i) => `${i.label} ${i.hint ?? ""} ${i.group}`.toLowerCase().includes(query)) : base;
  }, [all, extCmds, query]);
  useEffect(() => { if (active >= shown.length && shown.length) setActive(shown.length - 1); }, [shown.length, active]);

  if (!open) return null;
  const exec = (i: CmdItem) => { onClose(); i.run(); };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); setActive((n) => (shown.length ? (n + 1) % shown.length : 0)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((n) => (shown.length ? (n + shown.length - 1) % shown.length : 0)); }
    else if (e.key === "Enter") { e.preventDefault(); const it = shown[active]; if (it) exec(it); }
  };
  let lastGroup = "";
  return <div className="cmdk-overlay" role="dialog" aria-modal="true" aria-label="命令面板" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="cmdk-panel">
      <input ref={inputRef} className="cmdk-input" placeholder="搜索页面、设置、工单…（↑↓ 选择 · ↩ 执行 · Esc 关闭）"
        value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKeyDown} aria-label="命令搜索"/>
      <div className="cmdk-list" ref={listRef}>
        {!shown.length && <div className="cmdk-none">无匹配项</div>}
        {shown.map((it, i) => {
          const head = it.group !== lastGroup ? it.group : null;
          lastGroup = it.group;
          return (
            <div key={it.key}>
              {head && <div className="cmdk-group">{head}</div>}
              <button className={`cmdk-item${i === active ? " active" : ""}`} onMouseEnter={() => setActive(i)} onClick={() => exec(it)}>
                <span className="cmdk-label">{it.label}</span>
                {it.hint && <span className="cmdk-hint"><kbd>{it.hint}</kbd></span>}
              </button>
            </div>
          );
        })}
      </div>
      <div className="cmdk-foot"><span><kbd>↑</kbd><kbd>↓</kbd> 选择</span><span><kbd>↩</kbd> 执行</span><span><kbd>Esc</kbd> 关闭</span></div>
    </div>
  </div>;
}
