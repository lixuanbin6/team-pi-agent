import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { groupTickets, stageAction, STAGES, type Stage, type Ticket } from "./model";
import "./style.css";

type Tab = "board" | "chat" | "schedule" | "mcp";
type State = { tickets: Record<string, Ticket> };
type Role = { displayName: string; tools: string[]; cwd: string; readOnly: boolean };
type Task = { name: string; cron: string; role: string; prompt: string; enabled: boolean; lastRun?: { at: string; reply: string; ok: boolean } };
type Mcp = { name: string; path: string; enabled: boolean; env?: string; envReady: boolean };

const STAGE_NAME: Record<Stage, string> = { picked: "需求分析", confirmed: "已确认", developing: "开发中", done: "审查通过", cased: "已生成 Case", deployed: "已部署" };
const NAV: { id: Tab; icon: string; label: string }[] = [
  { id: "board", icon: "◫", label: "工作流" }, { id: "chat", icon: "⌁", label: "对话" },
  { id: "schedule", icon: "◷", label: "定时任务" }, { id: "mcp", icon: "◇", label: "MCP" },
];

export default function App() {
  const [tab, setTab] = useState<Tab>("board");
  const [state, setState] = useState<State>({ tickets: {} });
  const [roles, setRoles] = useState<Record<string, Role>>({});
  const [selected, setSelected] = useState<string>("");
  const [error, setError] = useState("");
  const refresh = () => Promise.all([api<State>("/state"), api<Record<string, Role>>("/roles")]).then(([s, r]) => { setState(s); setRoles(r); if (!selected) setSelected(Object.keys(s.tickets)[0] ?? ""); }).catch((e) => setError(e.message));
  useEffect(() => { refresh(); }, []);
  const ticket = state.tickets[selected];

  return <div className="shell">
    <aside>
      <div className="brand"><span className="logo">π</span><div><strong>Team Pi</strong><small>Agent Workflow</small></div></div>
      <nav>{NAV.map((n) => <button key={n.id} className={tab === n.id ? "active" : ""} onClick={() => setTab(n.id)}><span>{n.icon}</span>{n.label}</button>)}</nav>
      <div className="side-foot"><span className="live"/> Kernel online <code>:9800</code></div>
    </aside>
    <main>
      <header><div><h1>{NAV.find((n) => n.id === tab)?.label}</h1><p>{tab === "board" ? "工单是主角，角色是阶段执行器" : tab === "chat" ? "会话钉定工单与 worktree" : tab === "schedule" ? "定时触发只读智能体" : "项目级 extension 连接器"}</p></div>{error && <button className="error" onClick={() => setError("")}>{error} ×</button>}</header>
      {tab === "board" && <Board state={state} selected={selected} onSelect={setSelected} onRefresh={refresh} onChat={(id) => { setSelected(id); setTab("chat"); }} onError={setError}/>} 
      {tab === "chat" && <Chat ticket={ticket} roles={roles} onError={setError}/>} 
      {tab === "schedule" && <Schedule roles={roles} onError={setError}/>} 
      {tab === "mcp" && <McpPanel onError={setError}/>} 
    </main>
  </div>;
}

function Board({ state, selected, onSelect, onRefresh, onChat, onError }: { state: State; selected: string; onSelect: (id: string) => void; onRefresh: () => Promise<unknown>; onChat: (id: string) => void; onError: (e: string) => void }) {
  const groups = useMemo(() => groupTickets(state.tickets), [state]);
  const [id, setId] = useState(""); const [worktree, setWorktree] = useState("");
  const create = async () => { try { await api("/pin", { id, worktree, project: "hlk-be-parent" }); setId(""); setWorktree(""); await onRefresh(); onSelect(id); } catch (e: any) { onError(e.message); } };
  const advance = async (t: Ticket) => { const a = stageAction(t.stage); if (!a) return; try { await api("/advance", { id: t.id, to: a.to, confirm: a.confirm }); await onRefresh(); } catch (e: any) { onError(e.message); } };
  return <section className="page board-page">
    <div className="create-bar"><input aria-label="工单编号" value={id} onChange={(e) => setId(e.target.value)} placeholder="HLKCRM-0000"/><input aria-label="worktree路径" value={worktree} onChange={(e) => setWorktree(e.target.value)} placeholder="/path/to/worktree"/><button className="primary" disabled={!id || !worktree} onClick={create}>新建工单</button></div>
    <div className="board">{STAGES.map((stage) => <div className="column" key={stage}>
      <div className="column-head"><span className={`dot ${stage}`}/><strong>{STAGE_NAME[stage]}</strong><em>{groups[stage].length}</em></div>
      {groups[stage].map((t) => { const action = stageAction(t.stage); return <article className={selected === t.id ? "ticket selected" : "ticket"} key={t.id} onClick={() => onSelect(t.id)}>
        <div className="ticket-top"><code>{t.id}</code><span>{t.project ?? "hlk"}</span></div>
        <p>{t.worktree?.split("/").pop() ?? "未钉 worktree"}</p><small>{new Date(t.updatedAt).toLocaleString()}</small>
        <div className="ticket-actions"><button onClick={(e) => { e.stopPropagation(); onChat(t.id); }}>对话</button>{action && <button className="accent" onClick={(e) => { e.stopPropagation(); advance(t); }}>{action.label}</button>}</div>
      </article>; })}
      {!groups[stage].length && <div className="empty">暂无工单</div>}
    </div>)}</div>
  </section>;
}

function Chat({ ticket, roles, onError }: { ticket?: Ticket; roles: Record<string, Role>; onError: (e: string) => void }) {
  const [role, setRole] = useState("analyst"); const [message, setMessage] = useState(""); const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<{ who: string; text: string }[]>([]);
  const send = async () => { if (!ticket || !message.trim()) return; const q = message; setMessage(""); setHistory((h) => [...h, { who: "你", text: q }]); setBusy(true); try { const r = await api<{ reply: string }>("/prompt", { id: ticket.id, role, message: q }); setHistory((h) => [...h, { who: roles[role]?.displayName ?? role, text: r.reply }]); } catch (e: any) { onError(e.message); } finally { setBusy(false); } };
  if (!ticket) return <section className="page blank">请先在工作流看板选择工单</section>;
  const cfg = roles[role];
  return <section className="page chat-layout"><div className="chat-main"><div className="chat-meta"><code>{ticket.id}</code><span>{STAGE_NAME[ticket.stage]}</span><small>{ticket.worktree}</small></div><div className="messages">{!history.length && <div className="hero-empty"><b>从当前阶段继续</b><span>角色只能使用徽章里列出的工具，cwd 已钉定。</span></div>}{history.map((m, i) => <div className={m.who === "你" ? "message mine" : "message"} key={i}><strong>{m.who}</strong><pre>{m.text}</pre></div>)}</div><div className="composer"><textarea value={message} onChange={(e) => setMessage(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} placeholder="输入消息，Enter 发送…"/><button className="primary" disabled={busy || !message.trim()} onClick={send}>{busy ? "运行中" : "发送"}</button></div></div>
    <aside className="role-panel"><h3>执行角色</h3><select value={role} onChange={(e) => setRole(e.target.value)}>{Object.entries(roles).map(([k, v]) => <option value={k} key={k}>{v.displayName}</option>)}</select>{cfg && <><label>边界</label><div className="chips">{cfg.tools.map((t) => <code key={t}>{t}</code>)}</div><label>工作目录</label><p className="path">{cfg.cwd}</p><label>模式</label><p>{cfg.readOnly ? "只读" : "可写（受阶段门控）"}</p></>}</aside>
  </section>;
}

function Schedule({ roles, onError }: { roles: Record<string, Role>; onError: (e: string) => void }) {
  const [tasks, setTasks] = useState<Record<string, Task>>({}); const [running, setRunning] = useState("");
  const refresh = () => api<Record<string, Task>>("/schedule").then(setTasks).catch((e) => onError(e.message));
  useEffect(() => { refresh(); }, []);
  const toggle = (t: Task) => api("/schedule/toggle", { name: t.name, enabled: !t.enabled }).then(refresh).catch((e) => onError(e.message));
  const run = async (t: Task) => { setRunning(t.name); try { await api("/schedule/run", { name: t.name }); await refresh(); } catch (e: any) { onError(e.message); } finally { setRunning(""); } };
  return <section className="page"><div className="stats"><Stat label="任务数" value={Object.keys(tasks).length}/><Stat label="运行中" value={Object.values(tasks).filter((t) => t.enabled).length}/><Stat label="上次成功" value={Object.values(tasks).filter((t) => t.lastRun?.ok).length}/></div><div className="list">{Object.values(tasks).map((t) => <article className="row-card" key={t.name}><button className={t.enabled ? "switch on" : "switch"} onClick={() => toggle(t)} aria-label={`${t.name} 开关`}><i/></button><div className="row-body"><div><strong>{t.name}</strong><span className="pill">{roles[t.role]?.displayName ?? t.role}</span></div><code>{t.cron}</code><p>{t.prompt}</p>{t.lastRun && <details><summary>{t.lastRun.ok ? "✓" : "!"} 上次运行 {new Date(t.lastRun.at).toLocaleString()}</summary><pre>{t.lastRun.reply}</pre></details>}</div><button onClick={() => run(t)} disabled={running === t.name}>{running === t.name ? "运行中" : "立即运行"}</button></article>)}</div></section>;
}

function McpPanel({ onError }: { onError: (e: string) => void }) {
  const [items, setItems] = useState<Mcp[]>([]); const [status, setStatus] = useState<Record<string, string>>({});
  const refresh = () => api<Mcp[]>("/mcp").then(setItems).catch((e) => onError(e.message)); useEffect(() => { refresh(); }, []);
  const toggle = (m: Mcp) => api("/mcp/toggle", { name: m.name, enabled: !m.enabled }).then(refresh).catch((e) => onError(e.message));
  const test = async (m: Mcp) => { setStatus((s) => ({ ...s, [m.name]: "测试中…" })); try { const r = await api<{ ok: boolean; message: string }>("/mcp/test", { name: m.name }); setStatus((s) => ({ ...s, [m.name]: `${r.ok ? "✓" : "!"} ${r.message}` })); } catch (e: any) { setStatus((s) => ({ ...s, [m.name]: `! ${e.message}` })); } };
  return <section className="page"><div className="notice"><span>◇</span><div><b>项目级 MCP</b><p>启停会销毁旧会话；新会话按 workspace.json 加载 enabled connector。</p></div></div><div className="list">{items.map((m) => <article className="row-card" key={m.name}><button className={m.enabled ? "switch on" : "switch"} onClick={() => toggle(m)} aria-label={`${m.name} 开关`}><i/></button><div className="row-body"><div><strong>{m.name}</strong><span className={m.envReady ? "pill ok" : "pill warn"}>{m.envReady ? "凭据就绪" : `缺 ${m.env}`}</span></div><code>{m.path}</code><p>{status[m.name] ?? (m.enabled ? "已启用" : "已停用")}</p></div><button onClick={() => test(m)}>连接测试</button></article>)}</div></section>;
}

const Stat = ({ label, value }: { label: string; value: number }) => <div className="stat"><strong>{value}</strong><span>{label}</span></div>;
