import { useEffect, useMemo, useRef, useState } from "react";
import { api, base } from "./api";
import { groupTickets, stageAction, STAGES, type Stage, type Ticket } from "./model";
import "./style.css";
import "./provider-form.css";

const home = ""; // ponytail: 浏览器拿不到 homedir，初始目录由 kernel /projects/scan 决定（不传 root 参数）

const STAGE_NAME: Record<Stage, string> = { picked: "需求分析", confirmed: "已确认", developing: "开发中", done: "审查通过", cased: "已生成 Case", deployed: "已部署" };

type Tab = "board" | "chat" | "schedule" | "mcp" | "providers" | "skills";
type State = { tickets: Record<string, Ticket>; busy?: string[] };
type Role = { displayName: string; tools: string[]; cwd: string; readOnly: boolean; model: string };
type Task = { name: string; cron: string; role: string; prompt: string; enabled: boolean; lastRun?: { at: string; reply: string; ok: boolean } };
type Mcp = { name: string; path: string; enabled: boolean; env?: string; envReady: boolean };
type Provider = { name: string; hasKey: boolean; baseUrl?: string; api: "openai-completions" | "openai-responses" | "anthropic-messages"; models: { id: string; name: string; reasoning: boolean }[] };
type ModelGroup = { provider: string; models: { id: string; name: string; reasoning: boolean; levels: string[] }[] };
type Workspace = { current: string; list: { name: string; kind: "project" | "agent" }[] };
type Conv = { id: string; role: string; seq: number; title?: string; count: number; updatedAt: string; preview: string };

// 本机目录选择弹层：像 Hermes 的 folder picker——面包屑 + 目录列表，不靠手敲路径
function openProjModal(onError: (e: string) => void, refresh: (reset?: boolean) => Promise<unknown>) {
  const scan = (dir?: string) => api<{ root: string; parent: string; dirs: { name: string; git: boolean }[] }>(`/projects/scan${dir ? `?root=${encodeURIComponent(dir)}` : ""}`);
  const overlay = document.createElement("div"); overlay.className = "modal-overlay";
  const close = () => overlay.remove();
  let cur = "";          // 当前浏览目录；空 = 用 kernel 默认（~/workspace）
  let lastRoot = "";     // 最近一次 scan 返回的目录，创建时兜底
  const render = async () => {
    let d: Awaited<ReturnType<typeof scan>>;
    try { d = await scan(cur || undefined); } catch (e: any) { onError(e.message); return close(); }
    lastRoot = d.root;
    overlay.innerHTML = `<div class="modal"><div class="modal-head"><strong>新建项目 · 选择本机目录</strong><button class="modal-x">×</button></div>
      <div class="crumbs">${d.parent !== d.root ? `<a data-p="${d.parent}">← 上级</a>` : ""}<code>${d.root}</code></div>
      <div class="dir-list">${d.dirs.map((x) => `<button data-p="${d.root}/${x.name}" class="${x.git ? "has-git" : ""}">${x.git ? "⎇" : "▸"} ${x.name}${x.git ? '<em>git</em>' : ""}</button>`).join("") || "<p class='empty-dir'>空目录</p>"}</div>
      <div class="modal-foot"><input id="pj-name" placeholder="项目名（默认取目录名）"/><label class="opt"><input type="checkbox" id="pj-copy"/>复制到 ~/.pi workspaces（勾选）/ 直接引用本机目录（推荐）</label><button class="primary" id="pj-ok">创建</button></div></div>`;
    overlay.querySelector(".modal-x")!.addEventListener("click", close);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    for (const a of overlay.querySelectorAll("[data-p]")) a.addEventListener("click", () => { cur = a.getAttribute("data-p")!; render(); });
    overlay.querySelector("#pj-ok")!.addEventListener("click", async () => {
      const dir = cur || lastRoot;
      const name = (overlay.querySelector("#pj-name") as HTMLInputElement).value.trim() || dir.split("/").filter(Boolean).pop() || "project";
      const copy = (overlay.querySelector("#pj-copy") as HTMLInputElement).checked;
      if (!/^[a-zA-Z0-9][\w.-]*$/.test(name)) return onError("项目名只能含字母数字 . - _");
      try {
        await api("/projects/create", copy ? { name, repo: undefined } : { name, path: dir });
        close(); await refresh(true);
      } catch (e: any) { onError(e.message); }
    });
  };
  render();
  document.body.appendChild(overlay);
}

const NAV: { id: Tab; icon: string; label: string; desc: string }[] = [
  { id: "board", icon: "◫", label: "工作流", desc: "工单是主角，角色是阶段执行器" },
  { id: "chat", icon: "⌁", label: "对话", desc: "会话钉定工单与 worktree" },
  { id: "schedule", icon: "◷", label: "定时任务", desc: "定时触发只读智能体" },
  { id: "mcp", icon: "◇", label: "MCP", desc: "项目级 extension 连接器" },
  { id: "providers", icon: "⚡", label: "供应商", desc: "AI 模型供应商与密钥" },
  { id: "skills", icon: "✦", label: "技能", desc: "pi-workflows 团队技能库" },
];

export default function App() {
  const [tab, setTab] = useState<Tab>("board");
  const [state, setState] = useState<State>({ tickets: {} });
  const [roles, setRoles] = useState<Record<string, Role>>({});
  const [ws, setWs] = useState<Workspace>({ current: "", list: [] });
  const [selected, setSelected] = useState<string>("");
  const [error, setError] = useState("");
  const refresh = (reset = false) => Promise.all([api<State>("/state"), api<Record<string, Role>>("/roles"), api<Workspace>("/workspaces")]).then(([s, r, w]) => { setState(s); setRoles(r); setWs(w); if (reset || !selected) setSelected(Object.keys(s.tickets).find((k) => !k.startsWith("sched:") && (s.tickets[k].project ?? "hlk-be-parent") === w.current) ?? ""); }).catch((e) => setError(e.message));
  useEffect(() => { refresh(); }, []);
  const selectWs = async (name: string) => { try { await api("/workspaces/select", { name }); await refresh(true); } catch (e: any) { setError(e.message); } };
  const ticket = state.tickets[selected];

  return <div className="shell">
    <aside>
      <div className="brand"><span className="logo">π</span><div><strong>Team Pi</strong><small>Agent Workflow</small></div></div>
      <nav>{NAV.map((n) => <button key={n.id} className={tab === n.id ? "active" : ""} onClick={() => setTab(n.id)}><span>{n.icon}</span>{n.label}</button>)}</nav>
      <div className="side-foot"><span className="live"/> Kernel <code>:9800</code></div>
    </aside>
    <main>
      <header>
        <div><h1>{NAV.find((n) => n.id === tab)?.label}</h1><p>{NAV.find((n) => n.id === tab)?.desc}</p></div>
        <div className="header-right">
          {error && <button className="error" onClick={() => setError("")}>{error} ×</button>}
          <label className="ws-picker">
            <span className="ws-icon">⌗</span>
            <select aria-label="工作区" value={ws.current} onChange={(e) => selectWs(e.target.value)}>
              {ws.list.map((w) => <option key={w.name} value={w.name}>{w.kind === "project" ? "项目" : "智能体"} · {w.name}</option>)}
            </select>
            <button className="ws-add" title="新建项目（可选本机目录）" onClick={() => openProjModal(setError, refresh)}>+</button>
          </label>
        </div>
      </header>
      {tab === "board" && <Board project={ws.current} state={state} selected={selected} onSelect={setSelected} onRefresh={refresh} onChat={(id) => { setSelected(id); setTab("chat"); }} onError={setError}/>}
      {tab === "chat" && <Chat ticket={ticket} roles={roles} onSelectTicket={setSelected} onRefresh={refresh} onError={setError}/>}
      {tab === "schedule" && <Schedule roles={roles} onError={setError}/>}
      {tab === "mcp" && <McpPanel onError={setError}/>}
      {tab === "providers" && <Providers onError={setError}/>}
      {tab === "skills" && <SkillsPanel onError={setError}/>}
    </main>
  </div>;
}

function Board({ project, state, selected, onSelect, onRefresh, onChat, onError }: { project: string; state: State; selected: string; onSelect: (id: string) => void; onRefresh: () => Promise<unknown>; onChat: (id: string) => void; onError: (e: string) => void }) {
  const visible = useMemo(() => Object.fromEntries(Object.entries(state.tickets).filter(([, t]) => (t.project ?? project) === project)), [state, project]);
  const groups = useMemo(() => groupTickets(visible), [visible]);
  const [id, setId] = useState(""); const [worktree, setWorktree] = useState("");
  const create = async () => { try { await api("/pin", { id, worktree: worktree || undefined, project }); setId(""); setWorktree(""); await onRefresh(); onSelect(id); } catch (e: any) { onError(e.message); } };
  // 新建工单：项目下拉 + worktree 目录浏览器（复用新建项目的 modal，选中即回填路径，不手敲）
  const wtModal = (apply: (path: string) => void) => {
    const scan = (dir?: string) => api<{ root: string; parent: string; dirs: { name: string; git: boolean }[] }>(`/projects/scan${dir ? `?root=${encodeURIComponent(dir)}` : ""}`);
    const overlay = document.createElement("div"); overlay.className = "modal-overlay";
    const close = () => overlay.remove();
    let cur = "";
    const render = async () => {
      let d: Awaited<ReturnType<typeof scan>>;
      try { d = await scan(cur || undefined); } catch (e: any) { onError(e.message); return close(); }
      overlay.innerHTML = `<div class="modal"><div class="modal-head"><strong>选择工作树目录</strong><button class="modal-x">×</button></div>
        <div class="crumbs">${d.parent !== d.root ? `<a data-p="${d.parent}">← 上级</a>` : ""}<code>${d.root}</code></div>
        <div class="dir-list">${d.dirs.map((x) => `<button data-p="${d.root}/${x.name}" class="${x.git ? "has-git" : ""}">${x.git ? "⎇" : "▸"} ${x.name}${x.git ? '<em>git</em>' : ""}</button>`).join("") || "<p class='empty-dir'>空目录</p>"}</div>
        <div class="modal-foot"><button class="primary" id="wt-ok">选定 ${cur ? cur.split("/").filter(Boolean).pop() : "当前目录"}</button></div></div>`;
      overlay.querySelector(".modal-x")!.addEventListener("click", close);
      overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
      for (const a of overlay.querySelectorAll("[data-p]")) a.addEventListener("click", () => { cur = a.getAttribute("data-p")!; render(); });
      overlay.querySelector("#wt-ok")!.addEventListener("click", () => { if (cur) { apply(cur); close(); } });
    };
    render();
    document.body.appendChild(overlay);
  };
  const picker = () => wtModal(setWorktree);
  const pickerFor = (t: Ticket) => wtModal((p) => api("/pin", { id: t.id, worktree: p, project: t.project ?? project }).then(onRefresh).catch((err) => onError(err.message)));
  const advance = async (t: Ticket) => { const a = stageAction(t.stage); if (!a) return; try { await api("/advance", { id: t.id, to: a.to, confirm: a.confirm }); await onRefresh(); } catch (e: any) { onError(e.message); } };
  return <section className="page board-page">
    <div className="create-bar"><input aria-label="工单编号" value={id} onChange={(e) => setId(e.target.value)} placeholder="HLKCRM-0000"/><button className="ws-add" title="浏览本机目录选 worktree" onClick={picker}>⌗</button><input aria-label="worktree路径（留空用项目 repo）" value={worktree} onChange={(e) => setWorktree(e.target.value)} placeholder="留空 = 当前项目 repo"/><button className="primary" disabled={!id} onClick={create}>+ 新建工单</button></div>
    <div className="board">{STAGES.map((stage) => <div className="column" key={stage}>
      <div className="column-head"><span className={`dot ${stage}`}/><strong>{STAGE_NAME[stage]}</strong><em>{groups[stage].length}</em></div>
      {groups[stage].map((t) => { const action = stageAction(t.stage); const busy = state.busy?.includes(t.id); return <article className={selected === t.id ? "ticket selected" : "ticket"} key={t.id} onClick={() => onSelect(t.id)} onContextMenu={(e) => { e.preventDefault(); const w = prompt("设置工作区（worktree 路径）", t.worktree ?? ""); if (w !== null && w.trim()) api("/pin", { id: t.id, worktree: w.trim(), project: t.project ?? project }).then(onRefresh).catch((err) => onError(err.message)); }}>
        <div className="ticket-top"><code>{t.id}</code><span>{busy ? "⟳ 执行中" : t.project ?? "hlk"}</span></div>
        <p>{t.worktree?.split("/").pop() ?? "未钉 worktree"}</p><small title={t.worktree}>{new Date(t.updatedAt).toLocaleString()}</small>
        <div className="ticket-actions"><button onClick={(e) => { e.stopPropagation(); onChat(t.id); }}>对话</button>{action && <button className="accent" disabled={busy} title={busy ? "阶段执行中" : undefined} onClick={(e) => { e.stopPropagation(); advance(t); }}>{action.label}{action.confirm ? " ⏎" : ""}</button>}<button className="ws-add" title="改 worktree（目录浏览器）" onClick={(e) => { e.stopPropagation(); pickerFor(t); }}>⌗</button></div>
      </article>; })}
      {!groups[stage].length && <div className="empty">暂无工单</div>}
    </div>)}</div>
  </section>;
}

function Chat({ ticket, roles, onSelectTicket, onRefresh, onError }: { ticket?: Ticket; roles: Record<string, Role>; onSelectTicket: (id: string) => void; onRefresh: () => Promise<void>; onError: (e: string) => void }) {
  const [role, setRole] = useState("analyst"); const [message, setMessage] = useState(""); const [busy, setBusy] = useState(false);
  const [thinking, setThinking] = useState("high");
  const [thinkBuf, setThinkBuf] = useState("");
  const [modelRef, setModelRef] = useState("");
  const [activeModel, setActiveModel] = useState("");
  const [groups, setGroups] = useState<ModelGroup[]>([]);
  const [history, setHistory] = useState<{ who: string; text: string }[]>([]);
  const [convs, setConvs] = useState<Conv[]>([]);
  const [curSeq, setCurSeq] = useState(0);
  const [query, setQuery] = useState("");
  const activeKey = useRef("");
  const refreshConvs = () => api<Conv[]>("/conversations").then(setConvs).catch(() => {});
  useEffect(() => { refreshConvs(); }, []);
  useEffect(() => { activeKey.current = ticket ? `${ticket.id}:${role}` : ""; }, [ticket?.id, role]);
  useEffect(() => { setHistory([]); setCurSeq(0); if (ticket?.id) api<{ who: string; text: string }[]>(`/history?id=${encodeURIComponent(ticket.id)}&role=${role}`).then(setHistory).catch(() => {}); }, [ticket?.id, role]);
  const openConv = async (c: Conv) => { try { await api("/conversations/select", { id: c.id, role: c.role, seq: c.seq }); onSelectTicket(c.id); setRole(c.role); const h = await api<{ who: string; text: string }[]>(`/history?id=${encodeURIComponent(c.id)}&role=${c.role}&seq=${c.seq}`); setHistory(h); setCurSeq(c.seq); } catch (e: any) { onError(e.message); } };
  const deleteConv = async (c: Conv) => { if (!confirm(`删除会话 ${c.id}${c.seq > 1 ? ` #${c.seq}` : ""}？`)) return; try { const r = await fetch(base + "/conversations", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: c.id, role: c.role, seq: c.seq }) }); const d = await r.json(); if (!r.ok) throw new Error(d.error ?? "删除失败"); if (ticket?.id === c.id && role === c.role && curSeq === c.seq) { setHistory([]); setCurSeq(0); } await refreshConvs(); } catch (e: any) { onError(e.message); } };
  const newConversation = async () => { if (!ticket) return; try { const r = await api<{ seq: number }>("/conversations/new", { id: ticket.id, role }); setHistory([]); setCurSeq(r.seq); refreshConvs(); } catch (e: any) { onError(e.message); } };
  const renameConversation = async (c: Conv) => { const title = prompt("会话标题", c.title ?? `${c.id}${c.seq > 1 ? ` #${c.seq}` : ""}`); if (!title?.trim()) return; try { await api("/conversations/rename", { id: c.id, role: c.role, seq: c.seq, title }); refreshConvs(); } catch (e: any) { onError(e.message); } };
  const stop = async () => { if (!ticket) return; try { await api("/stop", { id: ticket.id, role }); setBusy(false); } catch (e: any) { onError(e.message); } };
  const shownConvs = convs.filter((c) => `${c.title ?? ""} ${c.id} ${c.role} ${c.preview}`.toLowerCase().includes(query.trim().toLowerCase()));
  const [liveTool, setLiveTool] = useState("");
  useEffect(() => {
    const es = new EventSource(base + "/events");
    es.onmessage = (ev) => { try { const d = JSON.parse(ev.data); if (d.key && d.key !== activeKey.current) return; if (d.type === "model") setActiveModel(`${d.provider}/${d.model}${d.thinking ? ` · ${d.thinking}` : ""}`); if (d.type === "tool") setLiveTool(`${d.name} ${String(JSON.stringify(d.args ?? {})).slice(0, 90)}`); if (d.type === "thinking") setThinkBuf((b) => (b + d.text).slice(-600)); if (d.type === "delta") setThinkBuf(""); if (d.type === "retry") { setLiveTool(`重试 ${d.attempt}/${d.maxAttempts} · ${Math.round((d.delayMs ?? 0) / 1000)}s · ${String(d.message).slice(0, 60)}`); } if (d.type === "error") onError(d.message); if (d.type === "done") { setBusy(false); setLiveTool(""); setThinkBuf(""); } } catch {} };
    return () => es.close();
  }, []);
  useEffect(() => { api<ModelGroup[]>("/models").then(setGroups).catch(() => {}); }, []);
  useEffect(() => {
    if (!groups.length) return;
    const [wantedId, wantedLevel = "high"] = (roles[role]?.model ?? "glm-5.2:high").split(":");
    const hit = groups.flatMap((g) => g.models.map((m) => ({ ...m, provider: g.provider }))).find((m) => m.id === wantedId) ?? { ...groups[0].models[0], provider: groups[0].provider };
    const ref = `${hit.provider}/${hit.id}`;
    setModelRef(ref);
    setThinking(hit.levels.includes(wantedLevel) ? wantedLevel : hit.levels.includes("high") ? "high" : hit.levels[hit.levels.length - 1]);
  }, [groups, role, roles]);
  const curModel = groups.flatMap((g) => g.models.map((m) => ({ ...m, provider: g.provider }))).find((m) => `${m.provider}/${m.id}` === modelRef);
  const send = async () => {
    if (!ticket || !message.trim()) return;
    const q = message; let queued = false;
    setMessage(""); setHistory((h) => [...h, { who: "你", text: q }]); setBusy(true);
    try {
      const r = await api<{ reply: string; queued?: boolean }>("/prompt", { id: ticket.id, role, message: q, thinking, model: modelRef || undefined });
      queued = Boolean(r.queued);
      if (queued) setHistory((h) => [...h, { who: "系统", text: "已插话：当前工具完成后送达" }]);
      else setHistory((h) => [...h, { who: roles[role]?.displayName ?? role, text: r.reply }]);
    } catch (e: any) { onError(e.message); }
    finally { if (!queued) setBusy(false); refreshConvs(); }
  };
  const cfg = roles[role];
  const renameWorktree = async () => { if (!ticket) return; const w = prompt("设置工作区（worktree 路径）", ticket.worktree ?? ""); if (w === null || !w.trim()) return; try { await api("/pin", { id: ticket.id, worktree: w.trim(), project: ticket.project }); await onRefresh(); } catch (e: any) { onError(e.message); } };
  return <section className="page chat-layout"><aside className="conv-panel"><div className="conv-head"><button className="primary" onClick={newConversation} disabled={!ticket}>+ 新对话</button><input aria-label="搜索会话" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索会话…"/></div><div className="conv-list">{shownConvs.map((c) => <div className="conv-row" key={`${c.id}:${c.role}:${c.seq}`}><button className={ticket?.id === c.id && role === c.role && curSeq === c.seq ? "conv-item active" : "conv-item"} onClick={() => openConv(c)} onDoubleClick={(e) => { e.stopPropagation(); renameConversation(c); }} title="双击重命名"><strong>{c.title ?? `${c.id}${c.seq > 1 ? ` #${c.seq}` : ""}`}</strong><em>{c.role} · {c.count} 条</em><small>{c.preview || "…"}</small></button><button className="conv-delete" aria-label={`删除 ${c.id} #${c.seq}`} onClick={() => deleteConv(c)}>×</button></div>)}</div></aside><div className="chat-main"><div className="chat-meta"><code>{ticket?.id ?? "未选择工单"}</code><span>{ticket ? STAGE_NAME[ticket.stage] : "历史会话"}</span>{activeModel && <span>{activeModel}</span>}<small className="wt-link" onClick={renameWorktree} title="点击设置工作区">{ticket ? (ticket.worktree ?? "⚠ 未钉 worktree，点击设置") : "从左侧选择历史，或先去工作流选择工单"}</small></div><div className="messages">{!history.length && <div className="hero-empty"><b>从当前阶段继续</b><span>角色只能使用右侧列出的工具，cwd 已钉定。</span></div>}{history.map((m, i) => <div className={m.who === "你" || m.who === "user" ? "message mine" : "message"} key={i}><strong>{m.who === "user" ? "你" : m.who}</strong><pre>{m.text}</pre></div>)}{busy && <div className="live-block">{(thinkBuf || liveTool) && <details open className="think-box"><summary>{liveTool ? `工具 ${liveTool.split(" ")[0]}` : "思考中…"}</summary>{thinkBuf && <pre>{thinkBuf}</pre>}</details>}{!thinkBuf && !liveTool && <div className="typing"><i/><i/><i/></div>}</div>}</div><div className="composer"><select aria-label="模型" value={modelRef} onChange={(e) => { setModelRef(e.target.value); const g2 = groups.flatMap((x) => x.models.map((m) => ({ ...m, provider: x.provider }))).find((m) => `${m.provider}/${m.id}` === e.target.value); const lv = g2?.levels ?? ["high"]; setThinking(lv.includes("high") ? "high" : lv[lv.length - 1]); }} className="think-select">{groups.map((g) => <optgroup key={g.provider} label={g.provider}>{g.models.map((m) => <option key={m.id} value={`${g.provider}/${m.id}`}>{m.name}</option>)}</optgroup>)}</select><select aria-label="思考级别" value={thinking} onChange={(e) => setThinking(e.target.value)} className="think-select">{(curModel?.levels ?? ["high"]).map((x) => <option key={x} value={x}>{x === "off" ? "思考关" : x}</option>)}</select><textarea disabled={!ticket} value={message} onChange={(e) => setMessage(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} placeholder="输入消息，Enter 发送…"/>{busy && <button className="stop-btn" onClick={stop}>停止</button>}<button className="primary" disabled={!ticket || !message.trim()} onClick={send}>{busy ? "插话 ⇥" : "发送"}</button></div></div>
    <aside className="role-panel"><h3>执行角色</h3><select value={role} onChange={(e) => setRole(e.target.value)}>{Object.entries(roles).map(([k, v]) => <option value={k} key={k}>{v.displayName}</option>)}</select>{cfg && <><label>边界</label><div className="chips">{cfg.tools.map((t) => <code key={t}>{t}</code>)}</div><label>工作目录</label><p className="path">{cfg.cwd}</p><label>模式</label><p>{cfg.readOnly ? "只读" : "可写（受阶段门控）"}</p></>}</aside>
  </section>;
}

function Schedule({ roles, onError }: { roles: Record<string, Role>; onError: (e: string) => void }) {
  const [tasks, setTasks] = useState<Record<string, Task>>({}); const [running, setRunning] = useState("");
  const [form, setForm] = useState<{ name: string; cron: string; role: string; prompt: string } | null>(null);
  const refresh = () => api<Record<string, Task>>("/schedule").then(setTasks).catch((e) => onError(e.message));
  useEffect(() => { refresh(); }, []);
  const toggle = (t: Task) => api("/schedule/toggle", { name: t.name, enabled: !t.enabled }).then(refresh).catch((e) => onError(e.message));
  const run = async (t: Task) => { setRunning(t.name); try { await api("/schedule/run", { name: t.name }); await refresh(); } catch (e: any) { onError(e.message); } finally { setRunning(""); } };
  const del = (t: Task) => { if (confirm(`删除任务 ${t.name}？`)) fetch(base + "/schedule", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: t.name }) }).then(refresh).catch((e) => onError(e.message)); };
  const save = async () => { if (!form) return; try { await api("/schedule", form); setForm(null); refresh(); } catch (e: any) { onError(e.message); } };
  return <section className="page">
    {form ? <div className="sched-form"><input placeholder="任务名" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })}/><input placeholder="cron（*/30 * * * *）" value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })}/><select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>{Object.entries(roles).map(([k, v]) => <option key={k} value={k}>{v.displayName}</option>)}</select><textarea placeholder="prompt" value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })}/><button className="primary" onClick={save} disabled={!form.name || !form.cron || !form.prompt}>保存</button><button onClick={() => setForm(null)}>取消</button></div>
    : <div className="create-bar"><button className="primary" onClick={() => setForm({ name: "", cron: "*/30 * * * *", role: "ops", prompt: "" })}>+ 新建任务</button></div>}
    <div className="stats"><Stat label="任务数" value={Object.keys(tasks).length}/><Stat label="启用中" value={Object.values(tasks).filter((t) => t.enabled).length}/><Stat label="上次成功" value={Object.values(tasks).filter((t) => t.lastRun?.ok).length}/></div><div className="list">{Object.values(tasks).map((t) => <article className="row-card" key={t.name}><button className={t.enabled ? "switch on" : "switch"} onClick={() => toggle(t)} aria-label={`${t.name} 开关`}><i/></button><div className="row-body"><div><strong>{t.name}</strong><span className="pill">{roles[t.role]?.displayName ?? t.role}</span></div><code>{t.cron}</code><p>{t.prompt}</p>{t.lastRun && <details><summary>{t.lastRun.ok ? "✓" : "!"} 上次运行 {new Date(t.lastRun.at).toLocaleString()}</summary><pre>{t.lastRun.reply}</pre></details>}
{!!(t as any).history?.length && <details><summary>历史 {(t as any).history.length} 条</summary>{(t as any).history.map((h: any, i: number) => <details key={i}><summary>{h.ok ? "✓" : "!"} {new Date(h.at).toLocaleString()}</summary><pre>{h.reply}</pre></details>)}</details>}</div><div className="row-actions"><button onClick={() => run(t)} disabled={running === t.name}>{running === t.name ? "运行中" : "立即运行"}</button><button onClick={() => setForm({ name: t.name, cron: t.cron, role: t.role, prompt: t.prompt })}>编辑</button><button className="danger-btn" onClick={() => del(t)}>删除</button></div></article>)}</div></section>;
}

function McpPanel({ onError }: { onError: (e: string) => void }) {
  const [items, setItems] = useState<Mcp[]>([]); const [status, setStatus] = useState<Record<string, string>>({});
  const refresh = () => api<Mcp[]>("/mcp").then(setItems).catch((e) => onError(e.message)); useEffect(() => { refresh(); }, []);
  const toggle = (m: Mcp) => api("/mcp/toggle", { name: m.name, enabled: !m.enabled }).then(refresh).catch((e) => onError(e.message));
  const test = async (m: Mcp) => { setStatus((s) => ({ ...s, [m.name]: "测试中…" })); try { const r = await api<{ ok: boolean; message: string }>("/mcp/test", { name: m.name }); setStatus((s) => ({ ...s, [m.name]: `${r.ok ? "✓" : "!"} ${r.message}` })); } catch (e: any) { setStatus((s) => ({ ...s, [m.name]: `! ${e.message}` })); } };
  return <section className="page"><div className="notice"><span>◇</span><div><b>项目级 MCP</b><p>启停会销毁旧会话；新会话按当前工作区的 workspace.json 加载 enabled connector。</p></div></div><div className="list">{items.map((m) => <article className="row-card" key={m.name}><button className={m.enabled ? "switch on" : "switch"} onClick={() => toggle(m)} aria-label={`${m.name} 开关`}><i/></button><div className="row-body"><div><strong>{m.name}</strong><span className={m.envReady ? "pill ok" : "pill warn"}>{m.envReady ? "凭据就绪" : `缺 ${m.env}`}</span></div><code>{m.path}</code><p>{status[m.name] ?? (m.enabled ? "已启用" : "已停用")}</p></div><button onClick={() => test(m)}>连接测试</button></article>)}</div></section>;
}

function Providers({ onError }: { onError: (e: string) => void }) {
  const [items, setItems] = useState<Provider[]>([]); const [editing, setEditing] = useState<string>(""); const [key, setKey] = useState("");
  const [status, setStatus] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState(false); const [nName, setNName] = useState(""); const [nKey, setNKey] = useState(""); const [nUrl, setNUrl] = useState("");
  const [nApi, setNApi] = useState<Provider["api"]>("openai-completions"); const [nModels, setNModels] = useState<string[]>([]); const [modelDraft, setModelDraft] = useState(""); const [discovering, setDiscovering] = useState(false);
  const refresh = () => api<Provider[]>("/providers").then(setItems).catch((e) => onError(e.message)); useEffect(() => { refresh(); }, []);
  const save = async (name: string) => { try { await api("/providers", { name, apiKey: key }); setEditing(""); setKey(""); await refresh(); } catch (e: any) { onError(e.message); } };
  const test = async (name: string) => { setStatus((s) => ({ ...s, [name]: "测试中…" })); try { const r = await api<{ ok: boolean; message: string }>("/providers/test", { name }); setStatus((s) => ({ ...s, [name]: `${r.ok ? "✓" : "!"} ${r.message}` })); } catch (e: any) { setStatus((s) => ({ ...s, [name]: `! ${e.message}` })); } };
  const fetchModels = async (name: string) => { setStatus((s) => ({ ...s, [name]: "获取模型中…" })); try { const r = await api<{ count: number; endpoint: string }>("/providers/models", { name }); setStatus((s) => ({ ...s, [name]: `✓ 已获取 ${r.count} 个模型` })); await refresh(); } catch (e: any) { setStatus((s) => ({ ...s, [name]: `! ${e.message}` })); } };
  const addManualModel = () => { const id = modelDraft.trim(); if (id && !nModels.includes(id)) setNModels((m) => [...m, id]); setModelDraft(""); };
  const discover = async () => { setDiscovering(true); try { const r = await api<{ baseUrl: string; models: string[] }>("/providers/discover", { baseUrl: nUrl, apiKey: nKey, api: nApi }); setNUrl(r.baseUrl); setNModels(r.models); } catch (e: any) { onError(e.message); } finally { setDiscovering(false); } };
  const resetAdd = () => { setAdding(false); setNName(""); setNKey(""); setNUrl(""); setNApi("openai-completions"); setNModels([]); setModelDraft(""); };
  const add = async () => { try { await api("/providers", { name: nName, apiKey: nKey, baseUrl: nUrl, api: nApi, models: nModels }); resetAdd(); refresh(); } catch (e: any) { onError(e.message); } };
  return <section className="page">
    <div className="notice"><span>⚡</span><div><b>AI 供应商</b><p>密钥写入 ~/.pi/agent/auth.json（pi 引擎真源）；模型目录来自 models-store.json。</p></div></div>
    {adding ? <div className="provider-form-shell">
      <div className="provider-form-head"><div><h2>添加模型供应商</h2><p>配置一个自定义 API 端点和初始模型。</p></div><button aria-label="关闭" onClick={resetAdd}>×</button></div>
      <div className="provider-form-body">
        <label><span>名称（供应商 ID）</span><input placeholder="如：zhipu-glm" value={nName} onChange={(e) => setNName(e.target.value)}/></label>
        <label><span>Base URL</span><input placeholder="https://api.example.com/v1" value={nUrl} onChange={(e) => setNUrl(e.target.value)}/></label>
        <label><span>API Key</span><input type="password" placeholder="输入 API Key" value={nKey} onChange={(e) => setNKey(e.target.value)}/></label>
        <label><span>API 格式</span><select value={nApi} onChange={(e) => { setNApi(e.target.value as Provider["api"]); setNModels([]); }}><option value="anthropic-messages">Anthropic Messages (/v1/messages)</option><option value="openai-completions">Chat Completions (/chat/completions)</option><option value="openai-responses">Responses (/responses)</option></select></label>
        <div className="model-builder">
          <div className="model-builder-head"><div><strong>初始模型</strong><small>{nModels.length} 个</small></div>{nApi !== "anthropic-messages" && <button onClick={discover} disabled={!nUrl || !nKey || discovering}>{discovering ? "获取中…" : "自动获取模型"}</button>}</div>
          <div className="model-input"><input placeholder="输入模型 ID，如 gpt-5.6" value={modelDraft} onChange={(e) => setModelDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addManualModel(); } }}/><button onClick={addManualModel} disabled={!modelDraft.trim()}>+ 添加模型</button></div>
          <div className="model-list">{nModels.map((id) => <div className="model-row" key={id}><code>{id}</code><button aria-label={`删除 ${id}`} onClick={() => setNModels((m) => m.filter((x) => x !== id))}>×</button></div>)}{!nModels.length && <p>还没有模型。可手动添加，或从 OpenAI 兼容端点自动获取。</p>}</div>
        </div>
      </div>
      <div className="provider-form-foot"><p><span>i</span> 添加供应商前，请至少添加一个模型。</p><div><button onClick={resetAdd}>取消</button><button className="primary" onClick={add} disabled={!nName || !nUrl || !nKey || !nModels.length}>添加供应商</button></div></div>
    </div>
    : <div className="create-bar"><button className="primary" onClick={() => setAdding(true)}>+ 新增供应商</button></div>}
    <div className="provider-grid">{items.map((p) => <article className="provider-card" key={p.name}>
      <div className="provider-head"><strong>{p.name}</strong><div><span className="pill">{p.api}</span><span className={p.hasKey ? "pill ok" : "pill warn"}>{p.hasKey ? "已配置密钥" : "未配置"}</span></div></div>
      {p.baseUrl && <code>{p.baseUrl}</code>}
      <div className="chips">{p.models.map((m) => <code key={m.id} title={m.id}>{m.name}{m.reasoning ? " ✦" : ""}</code>)}</div>
      <p className="test-line">{status[p.name] ?? ""}</p>
      <div className="provider-actions"><button onClick={() => test(p.name)}>连接测试</button><button onClick={() => fetchModels(p.name)}>获取模型</button></div>
      {editing === p.name ? <div className="key-edit"><input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="API Key"/><button className="primary" onClick={() => save(p.name)}>保存</button><button onClick={() => { setEditing(""); setKey(""); }}>取消</button></div>
        : <button onClick={() => { setEditing(p.name); setKey(""); }}>{p.hasKey ? "更换密钥" : "配置密钥"}</button>}
    </article>)}</div>
  </section>;
}

function SkillsPanel({ onError }: { onError: (e: string) => void }) {
  const [items, setItems] = useState<{ name: string; description: string; enabled: boolean }[]>([]);
  const refresh = () => api<{ name: string; description: string; enabled: boolean }[]>("/skills").then(setItems).catch((e) => onError(e.message));
  useEffect(() => { refresh(); }, []);
  const toggle = (s2: any) => api("/skills/toggle", { name: s2.name, enabled: !s2.enabled }).then(refresh).catch((e) => onError(e.message));
  return <section className="page"><div className="notice"><span>✦</span><div><b>团队技能库</b><p>来自 pi-workflows/_shared/skills（MR 评审后生效）；启停销毁旧会话，下次召唤生效。</p></div></div><div className="list">{items.map((s) => <article className="row-card" key={s.name}><button className={s.enabled ? "switch on" : "switch"} onClick={() => toggle(s)} aria-label={`${s.name} 开关`}><i/></button><div className="row-body"><div><strong>{s.name}</strong><span className={s.enabled ? "pill ok" : "pill warn"}>{s.enabled ? "已启用" : "已停用"}</span></div><p>{s.description}</p></div></article>)}</div></section>;
}

const Stat = ({ label, value }: { label: string; value: number }) => <div className="stat"><strong>{value}</strong><span>{label}</span></div>;
