import { useEffect, useMemo, useRef, useState } from "react";
import { api, base } from "./api";
import { uiConfirm, uiPrompt, uiPick } from "./ui";
import type { State, Role, Workspace, Conv, Provider, ModelGroup } from "./ui";
import { groupTickets, prevStage, sprintsOf, stageAction, STAGES, type Stage, type Ticket } from "./model";
import "./style.css";
import { Schedule, MemoryPanel, KnowledgePanel, McpPanel, Providers, SkillsPanel } from "./panels";
import { RolesPanel } from "./roles-panel";
import { renderMd } from "./md";
import { WecomChannelPanel } from "./wecom-channel-panel";
import "./provider-form.css";

// 模型偶尔把系统注入的记忆块原样复述——渲染前剥离
const stripMemoryBlock = (s: string) => s.replace(/<memory-context>[\s\S]*?<\/memory-context>/g, "").trim();

// ---- toast 通知（U1）：右下堆叠，info/warn/error 三级；info 4s 自动消失，error 常驻、点击展开全文 ----
type ToastLevel = "info" | "warn" | "error";
type ToastAction = { label: string; run: () => void };
interface Toast { id: number; level: ToastLevel; text: string; expanded: boolean; action?: ToastAction }
let toastSeq = 0;
function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const notify = (text: string, level: ToastLevel = "error", action?: ToastAction) => {
    const id = ++toastSeq;
    setToasts((ts) => [...ts.slice(-4), { id, level, text, expanded: false, action }]); // ponytail: 最多同屏 5 条，再多覆盖最旧
    if (level !== "error") setTimeout(() => setToasts((ts) => ts.filter((t) => t.id !== id)), 4000);
  };
  const dismiss = (id: number) => setToasts((ts) => ts.filter((t) => t.id !== id));
  const toggle = (id: number) => setToasts((ts) => ts.map((t) => (t.id === id ? { ...t, expanded: !t.expanded } : t)));
  return { toasts, notify, dismiss, toggle };
}
function Toasts({ toasts, dismiss, toggle }: { toasts: Toast[]; dismiss: (id: number) => void; toggle: (id: number) => void }) {
  return <div className="toast-stack">{toasts.map((t) => <div key={t.id} className={`toast ${t.level}${t.expanded ? " expanded" : ""}`} onClick={() => toggle(t.id)}>
    <span className="toast-text">{t.text}</span>{t.action && <button className="toast-act" onClick={(e) => { e.stopPropagation(); t.action!.run(); dismiss(t.id); }}>{t.action.label}</button>}<button className="toast-x" aria-label="关闭" onClick={(e) => { e.stopPropagation(); dismiss(t.id); }}>×</button>
  </div>)}</div>;
}

// ---- C3: apiSafe——失败可见（onError）；后台轮询用 { silent: true }（断连由 C8 横幅提示，避免 toast 刷屏）----
function apiSafe<T = unknown>(url: string, body?: unknown, opts?: { onError?: (m: string) => void; silent?: boolean }): Promise<T | null> {
  return api<T>(url, body).catch((e: any) => { if (!opts?.silent) opts?.onError?.(String(e?.message ?? e)); return null; });
}

const home = ""; // ponytail: 浏览器拿不到 homedir，初始目录由 kernel /projects/scan 决定（不传 root 参数）

const STAGE_NAME: Record<Stage, string> = { picked: "需求分析", confirmed: "已确认", developing: "开发中", done: "审查通过", cased: "已生成 Case", testing: "接口测试", deployed: "已部署" };

const relativeAge = (at?: string) => {
  const ms = Date.now() - (Date.parse(at ?? "") || Date.now());
  const days = Math.floor(ms / 86400000);
  if (days > 0) return `${days}天`;
  const hours = Math.floor(ms / 3600000);
  if (hours > 0) return `${hours}小时`;
  const minutes = Math.max(1, Math.floor(ms / 60000));
  return `${minutes}分钟`;
};

type Tab = "board" | "chat" | "schedule" | "mcp" | "memory" | "knowledge" | "providers" | "skills";

// 深色确认弹层（替代浏览器原生 confirm——白底蓝钮和整站风格不在一个次元）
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
    overlay.innerHTML = `<div class="modal"><div class="modal-head"><strong>新建项目</strong><button class="modal-x" aria-label="关闭">×</button></div>
      <div class="proj-remote"><input id="pj-repo" placeholder="git 远程地址（填了走 repo 托管模式，自动 clone）"/><input id="pj-base" placeholder="基线分支（默认 main）" style="max-width:140px"/></div>
      <div class="crumbs">或选本机目录：${d.parent !== d.root ? `<a data-p="${d.parent}">← 上级</a>` : ""}<code>${d.root}</code></div>
      <div class="dir-list">${d.dirs.map((x) => `<button data-p="${d.root}/${x.name}" class="${x.git ? "has-git" : ""}">${x.git ? "⎇" : "▸"} ${x.name}${x.git ? '<em>git</em>' : ""}</button>`).join("") || "<p class='empty-dir'>空目录</p>"}</div>
      <div class="modal-foot"><input id="pj-name" placeholder="项目名（默认取目录名）"/><button class="primary" id="pj-ok">创建</button></div></div>`;
    overlay.querySelector(".modal-x")!.addEventListener("click", close);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    for (const a of overlay.querySelectorAll("[data-p]")) a.addEventListener("click", () => { cur = a.getAttribute("data-p")!; render(); });
    overlay.querySelector("#pj-ok")!.addEventListener("click", async () => {
      const dir = cur || lastRoot;
      const name = (overlay.querySelector("#pj-name") as HTMLInputElement).value.trim() || dir.split("/").filter(Boolean).pop() || "project";
      const repoUrl = ((overlay.querySelector("#pj-repo") as HTMLInputElement).value || "").trim();
      const base = ((overlay.querySelector("#pj-base") as HTMLInputElement).value || "").trim();
      if (!/^[a-zA-Z0-9][\w.-]*$/.test(name)) return onError("项目名只能含字母数字 . - _");
      try {
        await api("/projects/create", repoUrl ? { name, repo: repoUrl, baseBranch: base || undefined } : { name, path: dir });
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
  { id: "memory", icon: "◉", label: "记忆", desc: "项目级 mem0 记忆库与配置" },
  { id: "knowledge", icon: "▣", label: "知识库", desc: "功能知识索引与文档（按项目区分）" },
  { id: "providers", icon: "⚡", label: "供应商", desc: "AI 模型供应商与密钥" },
  { id: "skills", icon: "✦", label: "技能", desc: "pi-workflows 团队技能库" },
  { id: "roles", icon: "◉", label: "角色", desc: "指定角色与边界（工具/模型/人设，可配置）" },
  { id: "wecom", icon: "💬", label: "频道", desc: "企微智能机器人双向消息（WS 长连接，可配置）" },
];

// tab 与 URL hash 双向同步：刷新/前进后退/分享链接都停在当前菜单（#/chat 等）
const TAB_IDS = NAV.map((n) => n.id);
const tabFromHash = (): Tab => {
  const h = location.hash.replace(/^#\/?/, "") as Tab;
  return TAB_IDS.includes(h) ? h : "board";
};

export default function App() {
  const [tab, setTabState] = useState<Tab>(tabFromHash);
  const [roleHack, setRoleHack] = useState(""); // 看板跳对话时指定角色（提交审查→reviewer）
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem("pi:sidebar-collapsed") === "1");
  const setTab = (t: Tab) => { if (t !== tabFromHash()) location.hash = `/${t}`; setTabState(t); };
  useEffect(() => {
    const onHash = () => setTabState(tabFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const [state, setState] = useState<State>({ tickets: {} });
  const [roles, setRoles] = useState<Record<string, Role>>({});
  const [ws, setWs] = useState<Workspace>({ current: "", list: [] });
  const [selected, setSelected] = useState<string>("");
  const aliasMap = useMemo(() => Object.fromEntries(Object.values(state.tickets).filter((x) => x.alias).map((x) => [x.id, x.alias!])), [state]);
  const { toasts, notify, dismiss, toggle } = useToasts();
  const onError = (m: string, level: ToastLevel = "error", action?: ToastAction) => notify(m, level, action); // 兼容原 onError 形参；可带级别与行动按钮（C6）
  const refresh = (reset = false) => Promise.all([api<State>("/state"), api<Record<string, Role>>("/roles"), api<Workspace>("/workspaces")]).then(([s, r, w]) => {
    setState(s); setRoles(r); setWs(w);
    // 记住用户上次操作的工单（localStorage），刷新后恢复；仅在无记录/reset 时取第一个
    const last = localStorage.getItem("pi:lastTicket") ?? "";
    const candidates = Object.keys(s.tickets).filter((k) => !k.startsWith("sched:") && (s.tickets[k].project ?? w.current) === w.current);
    if (reset || (!selected && !(last && s.tickets[last]))) setSelected(candidates[0] ?? "");
    else if (last && s.tickets[last] && candidates.includes(last)) setSelected(last);
  }).catch((e) => onError(e.message));
  useEffect(() => { if (selected) localStorage.setItem("pi:lastTicket", selected); }, [selected]);
    useEffect(() => { refresh(); }, []);
  // 首次使用引导：一个供应商密钥都没有 → 顶栏横幅指到供应商页（配好即消失）
  const [needSetup, setNeedSetup] = useState(false);
  useEffect(() => { api<Provider[]>("/providers").then((ps) => setNeedSetup(Array.isArray(ps) && !ps.some((p) => p.hasKey))).catch((e: any) => onError(e.message)); }, []);
  // ponytail: 全局快捷键——数字 1-9 切页、? 呼出速查卡（输入框/弹层聚焦时不抢）
  const [kbdHelp, setKbdHelp] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || (el as HTMLElement).isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "?" || (e.shiftKey && e.key === "/")) { setKbdHelp((v) => !v); return; }
      if (e.key === "Escape") { setKbdHelp(false); return; }
      const n = Number(e.key);
      if (n >= 1 && n <= Math.min(9, NAV.length)) setTab(NAV[n - 1].id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // 云效写闸门：轮询状态 + SSE 触发即时拉取（pi:yunxiao 事件由 Chat 的 SSE onmessage 派发）
  const [gate, setGate] = useState<{ pending: boolean; tool: string | null; subject: string | null; until: number }>({ pending: false, tool: null, subject: null, until: 0 });
  useEffect(() => {
    const pull = () => apiSafe<{ pending: boolean; tool: string | null; subject: string | null; until: number }>("/yunxiao/state", undefined, { silent: true }).then((g) => { if (g) setGate(g); }); // C3: 10s 轮询静默——断连由 C8 横幅提示
    pull();
    const iv = setInterval(pull, 10000);
    window.addEventListener("pi:yunxiao", pull);
    return () => { clearInterval(iv); window.removeEventListener("pi:yunxiao", pull); };
  }, []);
  const gateDecide = async (ok: boolean) => {
    try {
      await api(`/yunxiao/${ok ? "confirm" : "discard"}`, { ok });
      setGate((g) => ({ ...g, pending: false, until: ok ? Date.now() + 600_000 : 0 }));
      notify(ok ? "云效写窗口已放行 10 分钟，已通知 agent 继续执行" : "云效草稿已丢弃", "info");
      // ponytail: 确认后自动续跑 developer（建云效任务的角色），agent 停轮等人点击→点击即继续，不用回「好」
      // ponytail: 确认后自动续跑 developer——但若该会话仍在生成（ask 答复已唤醒 agent），跳过补发防重复排队
      const devBusy = (state.busy ?? []).includes(selected);
      if (ok && selected && !devBusy) api("/prompt", { id: selected, role: "developer", message: "云效写窗口已放行（10 分钟内无需再等确认），继续创建刚才被拦截的父任务与子任务，完成后回报工单号。" }).catch((e: any) => onError(e.message));
    } catch (e: any) { onError(e.message); }
  };
  const selectWs = async (name: string) => { try { await api("/workspaces/select", { name }); await refresh(true); window.dispatchEvent(new Event("pi:refresh")); } catch (e: any) { onError(e.message); } };
  const deleteWs = async () => {
    const name = ws.current;
    if (!(await uiConfirm(`删除项目 ${name}？\nrepo 托管模式：pi 的全量克隆与 worktrees 一并删除；path 模式（本机目录引用）：只摘除引用，源目录不动。工单历史保留在 artifacts。`, { danger: true }))) return;
    try {
      const r = await api<{ removedDir: boolean }>("/projects/delete", { name, confirm: true });
      await refresh(true);
      notify(`项目 ${name} 已移除${r.removedDir ? "（含 pi 托管克隆）" : "（源目录未动）"}`, "info");
    } catch (e: any) { onError(e.message); }
  };
  const ticket = state.tickets[selected];

  return <div className={`shell${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
    <aside>
      <div className="brand"><span className="logo">π</span><div><strong>Team Pi</strong><small>Agent Workflow</small></div><button className="sidebar-toggle" aria-label={sidebarCollapsed ? "展开菜单" : "收起菜单"} title={sidebarCollapsed ? "展开菜单" : "收起菜单"} onClick={() => { const next = !sidebarCollapsed; setSidebarCollapsed(next); localStorage.setItem("pi:sidebar-collapsed", next ? "1" : "0"); }}>{sidebarCollapsed ? "›" : "‹"}</button></div>
      <nav>{NAV.map((n, i) => <button key={n.id} className={tab === n.id ? "active" : ""} title={`${n.label}（快捷键 ${i + 1}）`} onClick={() => setTab(n.id)}><span>{n.icon}</span>{n.label}{i < 9 && <kbd>{i + 1}</kbd>}</button>)}</nav>
      <div className="side-foot"><span className="live"/> Kernel <code>:9800</code></div>
    </aside>
    <main>
      <header>
        <div><h1>{NAV.find((n) => n.id === tab)?.label}</h1><p>{NAV.find((n) => n.id === tab)?.desc}</p></div>
        <div className="header-right">
          <label className="ws-picker">
            <span className="ws-icon">⌗</span>
            <select aria-label="工作区" value={ws.current} onChange={(e) => selectWs(e.target.value)}>
              {ws.list.map((w) => <option key={w.name} value={w.name}>{w.kind === "project" ? "项目" : "智能体"} · {w.name}</option>)}
            </select>
            <button className="ws-add" title="新建项目（可选本机目录）" onClick={() => openProjModal((m) => onError(m), refresh)}>+</button>
            <button className="ws-add ws-del" title="删除当前项目（确认框，path 模式源目录不动）" onClick={deleteWs}>×</button>
          </label>
        </div>
      </header>
      {gate.pending && <div className="gate-float">
        <div className="gate-float-head"><span className="gate-dot" aria-hidden="true"/>云效写入待确认<button className="toast-x" aria-label="关闭" onClick={() => gateDecide(false)}>×</button></div>
        <div className="gate-float-body">{gate.tool === "create_work_item" ? "创建工单" : gate.tool === "update_work_item" ? "更新工单" : "工单评论"}{gate.subject && <>「{gate.subject}」</>}</div>
        <div className="gate-float-actions"><button onClick={() => gateDecide(false)}>丢弃</button><button className="primary" onClick={() => gateDecide(true)}>确认放行（10 分钟写窗口）</button></div>
      </div>}
      {gate.until > Date.now() && !gate.pending && <div className="gate-float live"><div className="gate-float-head"><span className="gate-dot ok" aria-hidden="true"/>云效写窗口开放中（{Math.ceil((gate.until - Date.now()) / 60000)} 分钟）</div></div>}
      {needSetup && tab !== "providers" && <div className="setup-banner" role="button" onClick={() => setTab("providers")}>⚠️ 首次使用：还没有配置任何 AI 供应商密钥，点此前往「供应商」页添加（模型 Key + Base URL）</div>}
      {tab === "board" && <Board project={ws.current} state={state} selected={selected} onSelect={setSelected} onRefresh={refresh} onChat={(id, chatRole) => { setSelected(id); if (chatRole) setRoleHack(chatRole); // ponytail: 等空会话建好再进对话页，Chat 挂载拉的列表才会含新线
        const roleId = chatRole ?? "analyst"; api<{ seq: number }>("/conversations/new", { id, role: roleId }).catch(() => null).then(() => setTab("chat")); }} onError={onError}/>}
      {tab === "chat" && <Chat project={ws.current} tickets={state.tickets} ticket={ticket} roles={roles} aliasMap={aliasMap} busyList={state.busy ?? []} initialRole={roleHack} onSelectTicket={setSelected} onRefresh={refresh} onError={onError}/>}
      {tab === "schedule" && <Schedule roles={roles} onError={onError}/>}
      {tab === "mcp" && <McpPanel onError={onError}/>}
      {tab === "memory" && <MemoryPanel onError={onError}/>}
      {tab === "knowledge" && <KnowledgePanel onError={onError}/>}
      {tab === "providers" && <Providers onError={onError}/>}
      {tab === "skills" && <SkillsPanel onError={onError}/>}
      {tab === "roles" && <RolesPanel roles={roles} onError={onError} onRefresh={() => refresh()} />}
      {tab === "wecom" && <WecomChannelPanel onError={onError} />}
      <Toasts toasts={toasts} dismiss={dismiss} toggle={toggle}/>
      {kbdHelp && <div className="kbd-help" role="button" tabIndex={-1} onClick={() => setKbdHelp(false)}>
        <div className="kbd-help-card" onClick={(e) => e.stopPropagation()}>
          <h3>键盘快捷键</h3>
          <table><tbody>
            {NAV.map((n, i) => i < 9 ? <tr key={n.id}><td><kbd>{i + 1}</kbd></td><td>{n.label}</td></tr> : null)}
            <tr><td><kbd>?</kbd></td><td>呼出/关闭本速查卡</td></tr>
            <tr><td><kbd>Esc</kbd></td><td>关闭弹层</td></tr>
            <tr><td><kbd>双击会话名</kbd></td><td>重命名会话</td></tr>
            <tr><td><kbd>Enter</kbd></td><td>发送消息（对话输入框）</td></tr>
            <tr><td><kbd>Shift+Enter</kbd></td><td>输入框换行</td></tr>
          </tbody></table>
          <p className="kbd-hint">输入框内不生效 · 点任意处关闭</p>
        </div>
      </div>}
    </main>
  </div>;
}

function Board({ project, state, selected, onSelect, onRefresh, onChat, onError }: { project: string; state: State; selected: string; onSelect: (id: string) => void; onRefresh: () => Promise<unknown>; onChat: (id: string, chatRole?: string) => void; onError: (e: string, level?: ToastLevel, action?: ToastAction) => void }) {
  const [sprintFilter, setSprintFilter] = useState("");
  const [view, setView] = useState<"list" | "board">(() => (localStorage.getItem("pi:board-view") as "list" | "board") ?? "list"); // ponytail: 默认列表（云效风），看板保留可切
  const visible = useMemo(() => Object.fromEntries(Object.entries(state.tickets).filter(([, t]) => !t.id.startsWith("wecom:") && t.id !== "__global__" && (t.project ?? project) === project && !t.archived && (!sprintFilter || (t.sprint ?? "") === sprintFilter))), [state, project, sprintFilter]);
  const archived = useMemo(() => Object.values(state.tickets).filter((t) => t.archived && (t.project ?? project) === project), [state, project]);
  const doArchive = async (t: Ticket, on: boolean) => { try { await api("/meta", { id: t.id, archived: on }); await onRefresh(); } catch (e: any) { onError(e.message); } };
  const groups = useMemo(() => groupTickets(visible), [visible]);
  const sprints = useMemo(() => sprintsOf(Object.fromEntries(Object.entries(state.tickets).filter(([, t]) => (t.project ?? project) === project))), [state, project]);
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
      overlay.innerHTML = `<div class="modal"><div class="modal-head"><strong>选择工作树目录</strong><button class="modal-x" aria-label="关闭">×</button></div>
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
  const createWorktree = async (t: Ticket) => {
    try { await api("/worktree", { id: t.id }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  const cleanupWorktree = async (t: Ticket) => {
    if (!(await uiConfirm(`清理 ${t.id} 的 worktree？（目录与分支删除，MR 需已合并）`, { danger: true }))) return;
    try { await api("/worktree/cleanup", { id: t.id, confirm: true }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  const goBack = async (t: Ticket) => {
    const to = prevStage(t.stage); if (!to) return;
    try { await api("/advance", { id: t.id, to }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  // C5: 右键不再是唯一入口——「…」溢出菜单收编（右键保留）
  const openTicketMenu = async (t: Ticket) => {
    const kind = await uiPick(`工单 ${t.id} 操作`, [{ value: "wt", label: "设置工作区（worktree）" }, { value: "rel", label: `关联工单（当前 ${t.related?.join("、") || "无"}）` }]);
    if (kind === "rel") return setRelated(t);
    const repoPath = `~/.pi/workspaces/projects/${t.project ?? project}/repo`;
    const candidates = [...new Set([repoPath, ...Object.values(visible).filter((x) => x.worktree).map((x) => x.worktree!), t.worktree ?? ""].filter(Boolean))];
    const pick = await uiPick("设置工作区（worktree）", [...candidates.map((c) => ({ value: c, label: c })), { value: "__custom__", label: "手动输入路径…" }]);
    if (pick === null) return;
    let w = pick;
    if (pick === "__custom__") { const v = await uiPrompt("worktree 路径", t.worktree ?? ""); if (!v?.trim()) return; w = v.trim(); }
    api("/pin", { id: t.id, worktree: w, project: t.project ?? project }).then(onRefresh).catch((err) => onError(err.message));
  };
  const advance = async (t: Ticket) => {
    const a = stageAction(t.stage); if (!a) return;
    // 人工闸门：显式确认，写清去向（confirm:true 只是参数，这里才是"人拍板"）
    const effects: Partial<Record<Stage, string>> = {
      confirmed: "工单进入开发队列；对话中的分析会自动存为 picked 产物；将自动创建新对话（云效建子任务 + 开发）",
      deployed: "清除 worktree 提示会出现；云效状态同步待接入",
    };
    if (a.confirm && !(await uiConfirm(`人工闸门：确认将 ${t.id} 推进到「${STAGE_NAME[a.to]}」阶段？\n${effects[a.to] ? "下游：" + effects[a.to] : ""}`, { danger: a.to === "deployed" }))) return;
    if (a.to === "done") onError("审查执行中：已切到审查者对话，可看实时进度（编译+审查需数分钟）", "info");
    if (a.to === "cased") onError("Case 生成中：analyst 正在按 diff+设计产出交付 Case（约 1-3 分钟），完成后看板出现 📄 产物徽章", "info");
    try {
      await api("/advance", { id: t.id, to: a.to, confirm: a.confirm });
      // 确认需求后：自动新建 developer 对话并注入任务（云效父/子任务 + 按设计开发），用户只需在该对话里下指令
      if (a.to === "done") onChat(t.id, "reviewer"); // 跳到审查者对话（base 线=阶段执行同槽）
      if (a.to === "cased") onChat(t.id, "analyst"); // 跳到 analyst 对话看 Case 生成进度
      if (a.to === "confirmed") {
        onChat(t.id, "developer"); // 只切到开发对话备好；prompt 等 developing 阶段（developer 门控只在 developing 放行，confirmed 发必被拒）
        await api("/conversations/new", { id: t.id, role: "developer" });
      }
      if (a.to === "developing") {
        // 开始开发：developer 进场，先起草云效父子任务（走写闸门等人工确认），确认后再按设计编码
        onChat(t.id, "developer");
        await api("/prompt", { id: t.id, role: "developer", message: `两步任务：\n1) 在云效为本需求创建父任务（开发任务类型），再在其下创建后端子任务（拆分自 docs/ 设计文档）。写入需走 /yunxiao/confirm 闸门，起草后停下来等我确认。\n2) 等云效任务建完后再开始编码：find docs/ 定位设计文档（文件名含 ${t.id}），read 理解后按设计实现。先回复第 1 步的草稿清单。` }).catch((e: any) => onError(e.message));
      }
      await onRefresh();
    } catch (e: any) {
      // C6: 执行中/非法流转不再是冷冰冰的报错——人话 + 「查看状态」行动按钮
      const msg = String(e?.message ?? e);
      if ((e as any)?.status === 409 || /执行中|勿重复/.test(msg)) onError("阶段执行中：等卡片上 ⟳ 消失再推进（可先开对话看实时进度）", "warn", { label: "查看状态", run: () => onChat(t.id) });
      else if (/非法|门控|绑定|不能|拒绝/.test(msg)) onError(`${msg}——请检查阶段顺序，或先把工单切回对应阶段`, "warn", { label: "查看状态", run: () => onChat(t.id) });
      else onError(msg);
    }
  };
  // busy 轮询：阶段执行（reviewer 编译等）持续数分钟，按钮灰 + ⟳ 是唯一"还活着"信号
  useEffect(() => { const iv = setInterval(() => { apiSafe<State>("/state", undefined, { silent: true }).then((s) => { if (s) setStateHack({ busy: s.busy ?? [] }); }); }, 5000); return () => clearInterval(iv); }, []); // C3: 5s 轮询静默——断连由 C8 横幅提示
  const [stateHack, setStateHack] = useState<{ busy: string[] }>({ busy: [] });
  const busy = stateHack.busy;
  const [artifacts, setArtifacts] = useState<{ stage: string; verdict?: string; at: string; ref: string; reply?: string }[] | null>(null);
  const [events, setEvents] = useState<{ at: string; type: string; detail: string }[]>([]);
  const showArtifacts = (t: Ticket) => api<Record<string, any>>(`/artifacts?id=${encodeURIComponent(t.id)}`)
    .then((d) => { const { events: evs, ...arts } = d; setEvents(evs ?? []); setArtifacts(Object.entries(arts).map(([stage, v]) => ({ stage, ...v }))); })
    .catch((e: any) => onError(e.message));
  const isSharedRepo = (t: Ticket) => !!t.worktree && !t.worktree.includes("/worktrees/") && /\/projects\/[^/]+\/repo$/.test(t.worktree.replace(/\/+$/, ""));
  // ponytail: 已上线的单点 × = 归档（不是移除）——上线的只该归档；未上线的才真移除
  // ponytail: × 一律归档（含未上线）——会话历史与产物保留，「📦 归档」可恢复；硬删除走回收站彻底删除
  const removeTicket = async (t: Ticket) => {
    if (!(await uiConfirm(`归档工单 ${t.id}？（从看板移除，可在「📦 归档」恢复）`))) return;
    await doArchive(t, true);
  };
  const setAlias = async (t: Ticket) => {
    const v = await uiPrompt("设置别名（对话/搜索用）", t.alias ?? "");
    if (v === null) return;
    try { await api("/meta", { id: t.id, alias: v.trim() }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  // v6.2: 关联工单（同 sprint 内选，replace 语义全量提交）
  const setRelated = async (t: Ticket) => {
    // ponytail: 前后端联动——跨项目可选，label 带项目与阶段；再点已关联的=取消
    const pool = Object.values(state.tickets).filter((x) => x.id !== t.id && !x.id.startsWith("sched:") && !x.archived);
    if (!pool.length) return onError("没有其他工单可关联", "warn");
    const picked = await uiPick(`关联工单（当前：${t.related?.join("、") || "无"}；再点已关联的=取消）`, pool.map((x) => ({ value: x.id, label: `${x.id} · ${x.project ?? "hlk"} · ${STAGE_NAME[x.stage]}${t.related?.includes(x.id) ? " ✓已关联" : ""}` })));
    if (picked === null) return;
    const next = t.related?.includes(picked!) ? t.related!.filter((x) => x !== picked) : [...(t.related ?? []), picked!]; // 再点已关联的=取消
    try { await api("/meta", { id: t.id, related: next }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  const setSprint = async (t: Ticket) => {
    const v = await uiPrompt(`归入迭代（现有：${sprints.filter(Boolean).join("、") || "无"}；留空 = 未分组）`, t.sprint ?? "");
    if (v === null) return;
    try { await api("/meta", { id: t.id, sprint: v.trim() }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  // ponytail: 计划起止/云效状态镜像——行内原生控件直编，选择即存（不碰 stage，stage 走工作流）
  const patchPlan = async (t: Ticket, fields: Partial<Ticket>) => {
    try { await api("/meta", { id: t.id, ...fields }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  return <section className="page board-page">
    <div className="create-bar"><select aria-label="迭代筛选" value={sprintFilter} onChange={(e) => setSprintFilter(e.target.value)} className="think-select"><option value="">全部迭代</option>{sprints.map((s) => <option key={s} value={s}>{s || "未分组"}</option>)}</select><span className="sprint-closure" title="迭代闭环度：已部署/总数，按项目">{(() => { // v6.2: 每迭代已部署占比
      const src = sprintFilter ? Object.fromEntries(Object.entries(state.tickets).filter(([, t]) => (t.sprint ?? "") === sprintFilter)) : Object.fromEntries(Object.entries(state.tickets).filter(([, t]) => !sprintFilter && false));
      const scope = sprintFilter ? src : state.tickets;
      const byProj: Record<string, { done: number; total: number }> = {};
      for (const t of Object.values(scope)) { if (t.id.startsWith("sched:")) continue; const p = /-fe$|front|web/i.test(t.project ?? "") ? "前端" : "后端"; byProj[p] ??= { done: 0, total: 0 }; if (t.stage === "deployed") byProj[p]!.done++; byProj[p]!.total++; }
      const txt = Object.entries(byProj).map(([p, v]) => `${p} ${v.done}/${v.total}`).join(" · ");
      return txt || "无工单";
    })()}</span><input aria-label="工单编号" value={id} onChange={(e) => setId(e.target.value)} placeholder="HLKCRM-0000"/><button className="ws-add" title="浏览本机目录选 worktree" onClick={picker}>⌗</button><input aria-label="worktree路径（留空用项目 repo）" value={worktree} onChange={(e) => setWorktree(e.target.value)} placeholder="留空 = 当前项目 repo"/><button className="primary" disabled={!id} onClick={create}>+ 新建工单</button><button className="ws-add" title="列表/看板视图切换" onClick={() => { const next = view === "list" ? "board" : "list"; setView(next); localStorage.setItem("pi:board-view", next); }}>{view === "list" ? "◫ 看板" : "☰ 列表"}</button></div>
    {view === "list" ? <TicketList tickets={visible} selected={selected} onSelect={onSelect} busy={busy} onChat={onChat} advance={advance} goBack={goBack} pickerFor={pickerFor} removeTicket={removeTicket} doArchive={doArchive} showArtifacts={showArtifacts} setAlias={setAlias} setSprint={setSprint} setRelated={setRelated} patchPlan={patchPlan} onError={onError}/> : <div className="board">{STAGES.map((stage) => <div className="column" key={stage}>
      <div className="column-head"><span className={`dot ${stage}`}/><strong>{STAGE_NAME[stage]}</strong><em>{groups[stage].length}</em></div>
      {groups[stage].map((t) => { const action = stageAction(t.stage); const isBusy = busy.includes(t.id); const ticketArts = Object.fromEntries(Object.entries(t.artifacts ?? {}).map(([k, v]: [string, any]) => [k, v])); return <article className={selected === t.id ? "ticket selected" : "ticket"} key={t.id} onClick={() => onSelect(t.id)} onContextMenu={(e) => { e.preventDefault(); openTicketMenu(t); }}>
        <div className="ticket-top"><code role="button" title="点击设置别名（对话/搜索用）" style={{cursor:"pointer"}} onClick={(e) => { e.stopPropagation(); setAlias(t); }}>{t.alias ?? t.id}</code><span role="button" title="点击归入迭代" style={{ cursor: "pointer" }} onClick={(e) => { e.stopPropagation(); setSprint(t); }}>{isBusy ? "⟳ 执行中" : t.sprint ? `🏃 ${t.sprint}` : t.project ?? "hlk"}</span>{t.pendingGate && !isBusy && <span className="gate-badge" title={`人工闸门：${STAGE_NAME[t.pendingGate.stage]} 待确认（自 ${new Date(t.pendingGate.requestedAt).toLocaleString()}）`}>⏎ 待确认</span>}{t.related?.length ? <span role="button" className="gate-badge" style={{ cursor: "pointer" }} title={`关联工单：${t.related.join("、")}（右键工单卡可改）`} onClick={(e) => { e.stopPropagation(); setRelated(t); }}>⇄ {t.related.join(" ")}</span> : ""}{(() => { const linkedBy = Object.values(state.tickets).filter((x) => x.related?.includes(t.id)).map((x) => x.id); return linkedBy.length ? <span className="gate-badge" title={`被关联：${linkedBy.join("、")}（对方可见本单上下文）`}>⛓ {linkedBy.join(" ")}</span> : ""; })()}</div>
        <p>{t.worktree ? (t.worktree.split("/").pop() === (t.alias ?? t.id) ? "✓ worktree 就绪" : t.worktree.split("/").pop()) : "未钉 worktree"}{t.worktree && !isSharedRepo(t) && t.worktree.split("/").pop() !== (t.alias ?? t.id) ? <em className="branch-tag" title={t.worktree}>⎇ {t.worktree.split("/").pop()}</em> : ""}</p>
        {isSharedRepo(t) && !isBusy && <button className="shared-warn" title="与其他工单共享 repo，点击创建独立 worktree 并行开发" onClick={(e) => { e.stopPropagation(); createWorktree(t); }}>⚠ 共享工作区 · 点击隔离</button>}
        <small title={t.worktree}>{new Date(t.updatedAt).toLocaleString()}</small>
        {Object.keys(ticketArts).length > 0 && <div className="artifacts-row">{Object.entries(ticketArts).map(([st, v]: [string, any]) => <button key={st} className={`verdict-badge ${v.verdict === "PASS" ? "pass" : v.verdict === "FAIL" ? "fail" : "doc"}`} title={`${STAGE_NAME[st as Stage] ?? st} 产物，点击查看`} onClick={(e) => { e.stopPropagation(); showArtifacts(t); }}>{v.verdict ?? "📄"} {STAGE_NAME[st as Stage] ?? st}</button>)}</div>}
        <div className="ticket-actions"><button onClick={(e) => { e.stopPropagation(); onChat(t.id); }}>对话</button>{action && <button className="accent" disabled={isBusy} title={isBusy ? "阶段执行中…" : action.confirm ? `人工闸门 → ${STAGE_NAME[action.to]}` : undefined} onClick={(e) => { e.stopPropagation(); advance(t); }}>{isBusy ? "⟳" : action.label}{!isBusy && action.confirm ? " ⏎" : ""}</button>}{t.stage === "developing" && <button className="ws-add" title="▶ 一键开发：developer 按设计要点在 worktree 实现" onClick={(e) => { e.stopPropagation(); onChat(t.id); api("/prompt", { id: t.id, role: "developer", message: `先 find docs/ 定位设计文档（文件名含 ${t.id}），read 理解后按设计实现。不要重新分析需求，不要读 claude-README.md（无关）。完成后跑测试并汇报改动清单。` }).then(() => onRefresh()).catch((err) => onError(err.message)); }}>▶</button>}<button className="ws-add" title={`回退到 ${STAGE_NAME[prevStage(t.stage)!]}`} onClick={(e) => { e.stopPropagation(); goBack(t); }}>←</button><button className="ws-add" title="改 worktree（目录浏览器）" onClick={(e) => { e.stopPropagation(); pickerFor(t); }}>⌗</button><button className="ws-add" title="更多操作：设 worktree / 关联工单（原右键菜单）" onClick={(e) => { e.stopPropagation(); openTicketMenu(t); }}>…</button>{t.stage === "deployed" && t.worktree && <button className="ws-add" title="清理 worktree（MR 合并后）" onClick={(e) => { e.stopPropagation(); cleanupWorktree(t); }}>🧹</button>}{t.stage === "deployed" && <button className="ws-add" title="归档：工单出看板，对话移入 history/archive" onClick={(e) => { e.stopPropagation(); doArchive(t, true); }}>📦</button>}<button className="ws-add" title="移除工单（历史与产物保留在磁盘）" onClick={(e) => { e.stopPropagation(); removeTicket(t); }}>×</button></div>
      </article>; })}
      {!groups[stage].length && <div className="empty">暂无工单——在「迭代」栏输入工单号新建，或切换迭代筛选</div>}
    </div>)}</div>}
    {archived.length > 0 && <details className="trash-panel" style={{ margin: "12px 0" }}><summary>📦 归档（{archived.length}）——对话在 history/archive，可恢复</summary>
      {archived.map((t) => <div className="trash-row" key={t.id}><span>{t.id}{t.alias ? ` · ${t.alias}` : ""} · {t.sprint ?? "未分组"}</span><button onClick={() => doArchive(t, false)}>恢复</button></div>)}
    </details>}
    {artifacts && <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setArtifacts(null); }}>
      <div className="modal artifacts-modal"><div className="modal-head"><strong>阶段产物</strong><button className="modal-x" aria-label="关闭" onClick={() => setArtifacts(null)}>×</button></div>
        {events.length > 0 && <details open className="events-box"><summary>时间线（{events.length}）</summary>{[...events].reverse().map((ev, i) => <div className="event-row" key={i}><code className={`event-type ${ev.type}`}>{ev.type}</code><span>{ev.detail}</span><em title={new Date(ev.at).toLocaleString()}>{relativeAge(ev.at)}前</em></div>)}</details>}
        {artifacts.map((a) => <details key={a.stage} open><summary>{a.verdict ? <span className={`verdict-badge ${a.verdict === "PASS" ? "pass" : "fail"}`}>{a.verdict}</span> : "📄"} {STAGE_NAME[a.stage as Stage] ?? a.stage} <em>{new Date(a.at).toLocaleString()}</em></summary><pre>{a.reply || "（全文见 " + a.ref + "）"}</pre></details>)}
      </div>
    </div>}
  </section>;
}

// ponytail: 云效风列表视图——表头灰底、实心状态胶囊、按阶段分组页签；单行一条、固定操作列
function TicketList({ tickets, selected, onSelect, busy, onChat, advance, goBack, pickerFor, removeTicket, doArchive, showArtifacts, setAlias, setSprint, setRelated, patchPlan, onError }: {
  tickets: Record<string, Ticket>; selected: string; onSelect: (id: string) => void; busy: string[];
  onChat: (id: string, chatRole?: string) => void; advance: (t: Ticket) => void; goBack: (t: Ticket) => void;
  pickerFor: (t: Ticket) => void; removeTicket: (t: Ticket) => void; doArchive: (t: Ticket, on: boolean) => void;
  showArtifacts: (t: Ticket) => void;
  setAlias: (t: Ticket) => void; setSprint: (t: Ticket) => void; setRelated: (t: Ticket) => void; patchPlan: (t: Ticket, fields: Partial<Ticket>) => void; onError: (m: string) => void;
}) {
  const [stageFilter, setStageFilter] = useState<Stage | "">("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [yxSyncing, setYxSyncing] = useState(false); // ponytail: 行内云效状态回写中（TicketList 作用域——行内控件在这，不在 ExpandRow）
  const all = Object.values(tickets).filter((t) => !t.id.startsWith("sched:")).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const byStage = groupTickets(Object.fromEntries(all.map((t) => [t.id, t])));
  const rows = stageFilter ? byStage[stageFilter] : all;
  return <div className="ticket-list">
    <div className="tl-groupbar">
      <em>按阶段：</em>
      <button className={stageFilter === "" ? "grp on" : "grp"} onClick={() => setStageFilter("")}>全部<sup>{all.length}</sup></button>
      {STAGES.map((st) => byStage[st].length > 0 && <button key={st} className={stageFilter === st ? "grp on" : "grp"} onClick={() => setStageFilter(stageFilter === st ? "" : st)}>{STAGE_NAME[st]}<sup>{byStage[st].length}</sup></button>)}
    </div>
    <div className="tl-table">
      <div className="tl-head"><span>工单</span><span>状态</span><span>负责人</span><span>计划开始</span><span>计划完成</span><span>worktree / 分支</span><span>更新时间</span><span className="tl-ops">操作</span></div>
      {rows.map((t) => {
        const action = stageAction(t.stage); const isBusy = busy.includes(t.id);
        const arts = Object.entries(t.artifacts ?? {});
        return <div className="tl-rowwrap" key={t.id}>
          <div className={selected === t.id ? "tl-row selected" : "tl-row"} onClick={() => onSelect(t.id)}>
          <span className="tl-exp" role="button" title="展开/收起" onClick={(e) => { e.stopPropagation(); setExpanded((s) => { const n = new Set(s); n.has(t.id) ? n.delete(t.id) : n.add(t.id); return n; }); }}>{expanded.has(t.id) ? "▾" : "▸"}</span>
          <span className="tl-id" title={`${t.id}${t.alias ? " · " + t.alias : ""}`}>{t.pendingGate && !isBusy && <span className="gate-badge" title="人工闸门待确认">⏎</span>}{t.alias ?? t.id}{(() => { const lb = Object.values(tickets).filter((x) => x.related?.includes(t.id)).map((x) => x.id); return lb.length ? <span className="gate-badge" title={`被关联：${lb.join("、")}`}>⛓{lb.length}</span> : ""; })()}</span>
          <span className="tl-stage"><span className={`tl-status ${t.stage}`}>{STAGE_NAME[t.stage]}</span>{isBusy && <em className="tl-busy">⟳ 执行中</em>}{t.sprint && <em className="tl-sprint" title="迭代">🏃{t.sprint}</em>}{arts.map(([st, v]: [string, any]) => <button key={st} className={`verdict-badge ${v.verdict === "PASS" ? "pass" : v.verdict === "FAIL" ? "fail" : "doc"}`} title={`${STAGE_NAME[st as Stage] ?? st} 产物`} onClick={(e) => { e.stopPropagation(); showArtifacts(t); }}>{v.verdict ?? "📄"}</button>)}</span>
          <span className="tl-wt" title={t.worktree ?? ""}>{t.worktree ? `⎇ ${t.worktree.split("/").pop()}` : "--"}</span>
          {/* ponytail: 三列原生控件行内直编（列序与表头一致）；云效状态选择即回写云效 */}
          <span className="tl-plan" onClick={(e) => e.stopPropagation()}>
            <span className="tl-assignee" title={t.yxAssignee ?? ""}>{t.yxAssignee ?? "--"}</span>
            <input type="date" className="plan-input" defaultValue={t.planStart ?? ""} onChange={(e) => patchPlan(t, { planStart: e.target.value })}/>
            <input type="date" className="plan-input" defaultValue={t.planEnd ?? ""} onChange={(e) => patchPlan(t, { planEnd: e.target.value })}/>
            <select className={`plan-select${t.yxStatus === "已完成" ? " st-done" : t.yxStatus === "进行中" ? " st-doing" : t.yxStatus === "已阻塞" ? " st-block" : ""}`} defaultValue={t.yxStatus ?? ""} onChange={(e) => { const v = e.target.value; patchPlan(t, { yxStatus: v }); if (v && /^HLKCRM-\d+$/.test(t.id)) { setYxSyncing(true); api<{ ok: boolean; message: string }>("/meta/yxsync", { id: t.id, yxStatus: v }).then((r) => { if (!r.ok && r.message) onError(`云效回写失败：${r.message}`, "warn"); }).catch((e2: any) => onError(`云效回写失败：${e2.message}`, "warn")).finally(() => setYxSyncing(false)); } }} disabled={yxSyncing}><option value="">--</option><option>未开始</option><option>进行中</option><option>已完成</option><option>已阻塞</option></select>
            {yxSyncing && <span className="tl-busy">⟳</span>}
          </span>
          <span className="tl-time">{t.updatedAt ? new Date(t.updatedAt).toLocaleDateString() : "--"}</span>
          <span className="tl-ops" onClick={(e) => e.stopPropagation()}>
            <button onClick={() => onChat(t.id)}>对话</button>
            {action && <button className="accent" disabled={isBusy} title={action.confirm ? `人工闸门 → ${STAGE_NAME[action.to]}` : undefined} onClick={() => advance(t)}>{isBusy ? "⟳" : action.label}</button>}
            <button className="ws-add" title="回退" onClick={() => goBack(t)}>←</button>
            <button className="ws-add" title="改 worktree" onClick={() => pickerFor(t)}>⌗</button>
            {t.stage === "deployed" && <button className="ws-add" title="归档" onClick={() => doArchive(t, true)}>📦</button>}
            <button className="ws-add tl-del" title="移除工单（历史保留）" onClick={() => removeTicket(t)}>×</button>
          </span>
          </div>
          {expanded.has(t.id) && <ExpandRow key={t.id + ":d"} t={t} tickets={tickets} setAlias={setAlias} setSprint={setSprint} setRelated={setRelated} pickerFor={pickerFor} patchPlan={patchPlan} onError={onError}/>}
        </div>;
      })}
      {!rows.length && <div className="empty" style={{ padding: 24 }}>暂无工单</div>}
    </div>
  </div>;
}

// ponytail: 展开明细行——本地字段点按即改 + 云效子项懒加载（编号跳云效详情）
function ExpandRow({ t, tickets, setAlias, setSprint, setRelated, pickerFor, patchPlan, onError }: {
  t: Ticket; tickets: Record<string, Ticket>;
  setAlias: (t: Ticket) => void; setSprint: (t: Ticket) => void; setRelated: (t: Ticket) => void;
  pickerFor: (t: Ticket) => void; patchPlan: (t: Ticket, fields: Partial<Ticket>) => void; onError: (m: string) => void;
}) {
  const [kids, setKids] = useState<{ serial: string; subject: string; status: string; assignee: string; url: string }[] | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!/^HLKCRM-\d+$/.test(t.id)) return;
    let alive = true;
    setLoading(true);
    api<{ items: { serial: string; subject: string; status: string; assignee: string; url: string }[] }>(`/yunxiao/children?id=${encodeURIComponent(t.id)}`)
      .then((d) => { if (alive) setKids(d.items ?? []); })
      .catch((e: any) => { if (alive) { setKids([]); onError(e.message); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [t.id]);
  return <div className="tl-detail" onClick={(e) => e.stopPropagation()}>
    <span className="tl-field"><em>别名</em><code role="button" title="点击修改" onClick={() => setAlias(t)}>{t.alias ?? "--"}</code></span>
    <span className="tl-field"><em>迭代</em><code role="button" title="点击修改" onClick={() => setSprint(t)}>{t.sprint ?? "--"}</code></span>
    <span className="tl-field tl-rel"><em>关联工单</em>{t.related?.length ? t.related.map((rid) => <code key={rid} role="button" title="点击修改关联" onClick={() => setRelated(t)}>⇄ {rid}{tickets[rid] ? ` ${STAGE_NAME[tickets[rid].stage]}` : ""}</code>) : <code role="button" title="点击添加关联" onClick={() => setRelated(t)}>--</code>}</span>
    <span className="tl-field"><em>worktree</em><code role="button" title="点击修改" onClick={() => pickerFor(t)}>{t.worktree ?? "--"}</code></span>
    <div className="tl-kids">
      <div className="tl-kids-head"><em>云效子项</em>{loading && <span className="tl-busy">⟳ 查询中…</span>}{kids && !kids.length && <span className="tl-faint">无子项（或工单号未匹配到云效）</span>}{kids && kids.length > 0 && <button className="ws-add" onClick={() => window.open(`https://devops.aliyun.com/projex/project/f9464a01e909d4da2a63b54e5d/workitem/search?keyword=${encodeURIComponent(t.id)}`, "_blank")}>在云效中打开 ↗</button>}</div>
      {kids?.map((k) => <KidRow key={k.serial} k={k} depth={0}/>)}
    </div>
  </div>;
}

// ponytail: 子项递归行——有下级可展开再查（每层单独拉，5min 缓存在 kernel）；状态列行内下拉直改（回写云效）
function KidRow({ k, depth }: { k: { serial: string; subject: string; status: string; assignee: string; url: string }; depth: number }) {
  const [open, setOpen] = useState(false);
  const [grandkids, setGrandkids] = useState<{ serial: string; subject: string; status: string; assignee: string; url: string }[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState(k.status);
  const [saving, setSaving] = useState(false);
  const changeStatus = (v: string) => {
    if (!v || v === status) return;
    const old = status; setStatus(v); setSaving(true);
    api<{ ok: boolean; message: string }>("/meta/yxsync", { id: k.serial, yxStatus: v })
      .then((r) => { if (!r.ok) { setStatus(old); if (r.message) console.warn("云效回写失败:", r.message); } })
      .catch(() => setStatus(old))
      .finally(() => setSaving(false));
  };
  const toggle = () => {
    setOpen((o) => !o);
    if (!open && !grandkids && !loading) {
      setLoading(true);
      api<{ items: typeof grandkids }>(`/yunxiao/children?id=${encodeURIComponent(k.serial)}&drill=1`)
        .then((d) => setGrandkids(d.items ?? []))
        .catch(() => setGrandkids([]))
        .finally(() => setLoading(false));
    }
  };
  return <>
    <div className={`tl-kid${depth > 0 ? " kid-nested" : ""}`} style={{ paddingLeft: depth * 16 }}>
      <button className={`kid-toggle${open ? " open" : ""}`} title={open ? "收起" : "查询子项"} onClick={toggle}>{loading ? "⟳" : "▸"}</button>
      <a className="tl-kid-id" href={k.url} target="_blank" rel="noreferrer" title="打开云效详情">{k.serial}</a>
      <span className="tl-kid-subject" title={k.subject}>{k.subject}</span>
      <span className="tl-kid-user" title={k.assignee}>{k.assignee}</span>
      {/* ponytail: 状态行内下拉直改——选择即回写云效（失败回滚显示） */}
      <select className={`tl-kid-status-edit ${status.includes("完成") ? "st-done" : status.includes("进行") || status.includes("开发") ? "st-doing" : "st-todo"}`} value={status} disabled={saving} onChange={(e) => changeStatus(e.target.value)}>
        <option value="未开始">未开始</option>
        <option value="处理中">处理中</option>
        <option value="已完成">已完成</option>
      </select>
    </div>
    {open && grandkids?.map((g) => <KidRow key={g.serial} k={g} depth={depth + 1}/>)}
    {open && grandkids && !grandkids.length && <div className="tl-faint kid-empty" style={{ paddingLeft: depth * 16 + 30 }}>无下级子项</div>}
  </>;
}

function Chat({ project, tickets: stateTickets, ticket, roles, aliasMap, busyList = [], initialRole = "", onSelectTicket, onRefresh, onError }: { project: string; initialRole?: string; tickets: Record<string, Ticket>; ticket?: Ticket; roles: Record<string, Role>; aliasMap: Record<string, string>; busyList: string[]; onSelectTicket: (id: string) => void; onRefresh: () => Promise<void>; onError: (e: string) => void }) {
  const [role, setRole] = useState(initialRole || "analyst");
  useEffect(() => { if (initialRole) setRole(initialRole); }, [initialRole]); // 看板跳转带角色
  const [message, setMessage] = useState(""); const [busy, setBusy] = useState(false);
  const draftKey = useRef("");
  const msgsRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const scrollToBottom = (smooth = true) => { msgsRef.current?.scrollTo({ top: msgsRef.current.scrollHeight, behavior: smooth ? "smooth" : "auto" }); };
  const saveDraft = () => { if (draftKey.current) localStorage.setItem(`pi:draft:${draftKey.current}`, message); };
  const loadDraft = (k: string) => { draftKey.current = k; setMessage(localStorage.getItem(`pi:draft:${k}`) ?? ""); };
  const [thinking, setThinking] = useState("high");
  const [thinkBuf, setThinkBuf] = useState("");
  const [modelRef, setModelRef] = useState("");
  const [activeModel, setActiveModel] = useState("");
  const [groups, setGroups] = useState<ModelGroup[]>([]);
  const [history, setHistory] = useState<{ who: string; text: string }[]>([]);
  const [convs, setConvs] = useState<Conv[]>([]);
  const [convsReady, setConvsReady] = useState(false);
  const [curSeq, setCurSeq] = useState(0);
  const [query, setQuery] = useState("");
  const activeKey = useRef("");
  const refreshConvs = () => api<Conv[]>("/conversations").then((d) => { setConvs(d); setConvsReady(true); }).catch((e: any) => onError(e.message));
  useEffect(() => { refreshConvs(); }, []);
  useEffect(() => { if (atBottom && history.length) scrollToBottom(false); }, [history.length]);
useEffect(() => { activeKey.current = ticket ? `${ticket.id}:${role}${curSeq > 1 ? `#${curSeq}` : ""}` : ""; }, [ticket?.id, role, curSeq]);
  useEffect(() => { if (ticket?.id) loadDraft(`${ticket.id}:${role}:auto`); }, [ticket?.id, role]);
  useEffect(() => {
    setHistory([]); setCurSeq(0); if (!ticket?.id) return;
    // 防串台：快速切换会话时，过期响应（旧会话的 /history）不得覆盖新会话的消息
    const reqKey = `${ticket.id}:${role}`;
    let cancelled = false;
    // 刷新后不丢生成中的内容：/history 附带 streaming 状态与已生成文本
    api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string; model?: string }; busy?: boolean }>(`/history?id=${encodeURIComponent(ticket.id)}&role=${role}`).then((d) => {
      if (cancelled) return;
      setHistory((() => {
              const msgs = d.msgs ?? [];
              const pu = pendingUserRef.current;
              if (!pu) return msgs;
              if (msgs.some((m) => m.who === "你" && m.text === pu.text)) { pendingUserRef.current = null; return msgs; }
              return [...msgs, { who: "你", text: pu.text } as any];
            })());
      if (d.streaming) { setBusy(true); setThinkBuf(d.streaming.text); if (d.streaming.model) setActiveModel(d.streaming.model); }
      else setBusy(false);
    }).catch((e: any) => { if (!cancelled) onError(e.message); });
    return () => { cancelled = true; };
  }, [ticket?.id, role]);
  const openConv = (() => { let seqStamp = 0; return async (c: Conv) => { const my = ++seqStamp; saveDraft(); // 切线先清上一条的流式残留，防串显示
    setThinkBuf(""); setLiveText(""); setLiveTool(""); deltaBuf.current = ""; loadDraft(`${c.id}:${c.role}:${c.seq}`); try { await api("/conversations/select", { id: c.id, role: c.role, seq: c.seq }).catch((e: any) => { if (String(e.message).includes("会话不存在")) { refreshConvs(); throw new Error("该会话已删除，列表已刷新"); } throw e; }); localStorage.setItem(`pi:seen:${c.id}:${c.role}:${c.seq}`, c.updatedAt); onSelectTicket(c.id); setRole(c.role); const h = await api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string } }>(`/history?id=${encodeURIComponent(c.id)}&role=${c.role}&seq=${c.seq}`); if (my !== seqStamp) return; setHistory(h.msgs ?? []); setCurSeq(c.seq);
          if (h.streaming) { setBusy(true); setThinkBuf(h.streaming.text); } } catch (e: any) { onError(e.message); } };}) ();
  // ponytail: 会话选中态持久化（id+role+seq），刷新后精确恢复到原对话线，不再乱跳
  const restoreKey = `pi:lastConv:${project}`;
  const jumpTarget = ticket?.id ? `${ticket.id}:${role}` : ""; // ponytail: 刚从看板跳转来的目标（id:role），挂载后列表里选中它
  useEffect(() => {
    if (!convsReady) return;
    const jump = jumpTarget ? convs.find((c) => `${c.id}:${c.role}` === jumpTarget) : undefined;
    const saved = localStorage.getItem(restoreKey);
    const mine = saved ? convs.find((c) => `${c.id}:${c.role}:${c.seq}` === saved) : undefined;
    const fallback = convs.filter((c) => !c.channel)[0];
    const target = jump ?? mine ?? fallback;
    if (target) openConv(target);
    else if (saved) localStorage.removeItem(restoreKey);
  }, [convsReady]); // ponytail: 只在会话列表首次加载完时恢复一次，后续切换由 openConv 自己写 localStorage
  useEffect(() => { if (ticket?.id && convsReady) localStorage.setItem(restoreKey, `${ticket.id}:${role}:${curSeq || 1}`); }, [ticket?.id, role, curSeq, convsReady]);
  useEffect(() => {
    if (!ticket && convs.length) { openConv(convs[0]); return; } // ponytail: 进对话页默认选中最新会话
    if (!ticket || busy) return;
    const mine = convs.filter((c) => c.id === ticket.id && c.role === role);
    if (!mine.length) return;
    const cur = mine.find((c) => c.seq === curSeq);
    // curSeq=0（刷新后未选线）或当前线 0 条且有内容的线存在 → 自动落到有数据的最新线
    // ponytail: 刚 /clear 的新空线不跳——localStorage 明确记录时尊重用户选择（否则 auto-jump 把刚清的屏又灌回旧消息）
    if (cur && !cur.count && localStorage.getItem("pi:lastConvClear") === `${ticket.id}:${role}`) return;
    if ((curSeq === 0 || (cur && cur.count === 0)) && mine.some((c) => c.count > 0)) {
      const best = mine.filter((c) => c.count > 0).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      openConv(best);
    }
  }, [convs, ticket?.id, role]);
  const deleteConv = async (c: Conv) => { if (!(await uiConfirm(`删除会话 ${c.id}${c.seq > 1 ? ` #${c.seq}` : ""}？（移入回收站，可在会话面板底部「回收站」恢复）`, { danger: true }))) return; try { const r = await fetch(base + "/conversations", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: c.id, role: c.role, seq: c.seq }) }); const d = await r.json(); if (!r.ok && r.status !== 404) throw new Error(d.error ?? "删除失败"); if (ticket?.id === c.id && role === c.role && curSeq === c.seq) { setHistory([]); setCurSeq(0); } await refreshConvs(); await refreshTrash(); } catch (e: any) { onError(e.message); } };
  // ponytail: 按组删除——组内每条线循环走同一 DELETE（回收站可整体恢复）
  const deleteConvGroup = async (label: string, items: Conv[]) => { if (!(await uiConfirm(`删除分组「${label}」下全部 ${items.length} 个会话？（移入回收站，可恢复）`, { danger: true }))) return; let ok = 0; for (const c of items) { try { const r = await fetch(base + "/conversations", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: c.id, role: c.role, seq: c.seq }) }); if (r.ok || r.status === 404) ok++; } catch {} } if (ticket && items.some((c) => c.id === ticket.id && c.role === role)) { setHistory([]); setCurSeq(0); } await refreshConvs(); await refreshTrash(); onError(`已删除 ${ok}/${items.length} 条`, "info"); };
  const [trash, setTrash] = useState<{ file: string; id: string; role: string; seq: number }[]>([]);
  const refreshTrash = () => api<{ file: string; id: string; role: string; seq: number }[]>("/trash").then(setTrash).catch((e: any) => onError(e.message));
  useEffect(() => { refreshTrash(); }, []);
  const purgeConv = async (f: string) => { if (!(await uiConfirm("从回收站彻底删除？（不可恢复）", { danger: true }))) return; try { await fetch(base + "/trash", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ file: f }) }); await refreshTrash(); } catch (e: any) { onError(e.message); } };
  const restoreConv = async (f: string) => { try { const r = await api<{ id: string; role: string; seq: number }>("/trash/restore", { file: f }); await refreshConvs(); await refreshTrash(); await openConv({ id: r.id, role: r.role, seq: r.seq, count: 0, updatedAt: "", preview: "" }); } catch (e: any) { onError(e.message); } };
  // ponytail: 新对话弹分组选择（全局 / 本项目工单），一组一次点击；绑工单顺手 /pin
  const newConversation = async () => {
    const opts = [
      { value: "__global__", label: "🌐 全局对话（不关联工单）" },
      ...Object.values(stateTickets).filter((t) => !t.id.startsWith("sched:") && !t.archived && t.id !== "__global__" && (t.project ?? project) === project).map((t) => ({ value: t.id, label: `${t.alias ?? t.id} · ${STAGE_NAME[t.stage]}` })),
    ];
    const v = await uiPick("新对话关联到哪个分组？", opts);
    if (v === null) return;
    const roleId = await uiPick("用哪个角色？", Object.entries(roles).map(([k, r]) => ({ value: k, label: r.displayName })));
    if (roleId === null) return;
    if (v !== "__global__") { try { await api("/pin", { id: v, project }); await onRefresh(); } catch (e: any) { return onError(e.message); } }
    try { const r = await api<{ seq: number }>("/conversations/new", { id: v, role: roleId }); setHistory([]); setThinkBuf(""); setLiveText(""); setLiveTool(""); setCurSeq(r.seq); refreshConvs(); onSelectTicket(v); setRole(roleId); } catch (e: any) { onError(e.message); }
  };
  const renameConversation = async (c: Conv) => { const title = await uiPrompt("会话标题", c.title ?? `${c.id}${c.seq > 1 ? ` #${c.seq}` : ""}`); if (!title?.trim()) return; try { await api("/conversations/rename", { id: c.id, role: c.role, seq: c.seq, title }); refreshConvs(); } catch (e: any) { onError(e.message); } };
  const stop = async () => { if (!ticket) return; try { await api("/stop", { id: ticket.id, role, seq: curSeq || undefined }); setBusy(false); } catch (e: any) { onError(e.message); } };
  // ponytail: 置顶为 UI 偏好，存 localStorage（key=pi:pinned），无 kernel 端点
  const pinnedKey = (c: Conv) => `pi:pinned:${c.id}:${c.role}:${c.seq}`;
  const isPinned = (c: Conv) => localStorage.getItem(pinnedKey(c)) === "1";
  const togglePin = (c: Conv) => { const k = pinnedKey(c); localStorage.setItem(k, localStorage.getItem(k) === "1" ? "0" : "1"); refreshConvs(); };
  // ponytail: 归档工单的对话从列表隐藏（票还在 state，历史不动；恢复归档即回来）——"工单删除/归档对话还在"根因
  const shownConvs = convs.filter((c) => {
    const t = stateTickets[c.id];
    if (t?.archived) return false;
    const q = query.trim().toLowerCase();
    const matchQ = `${c.title ?? ""} ${c.id} ${c.role} ${c.preview}`.toLowerCase().includes(q);
    return q ? matchQ : c.project === project; // ponytail: 有关键词跨项目搜，无关键词本项目
  });
  // 项目由页面右上角工作区选择器切换；列表内只按工单归并会话
  const convGroups = useMemo(() => {
    const g = new Map<string, { label: string; items: Conv[] }>();
    // ponytail: 频道会话（channel 有值）独立分组（「💬 频道名」），与工单/全局对话隔离降噪
    for (const c of shownConvs.filter((x) => x.channel)) {
      const label = `💬 ${c.channel}`;
      if (!g.has(label)) g.set(label, { label, items: [] });
      g.get(label)!.items.push(c);
    }
    for (const c of shownConvs.filter((x) => !x.channel)) {
      const label = c.id === "__global__" ? (aliasMap[c.id] ?? "全局对话") : (aliasMap[c.id] ?? c.id);
      if (!g.has(c.id)) g.set(c.id, { label, items: [] });
      g.get(c.id)!.items.push(c);
    }
    return [...g.entries()].map(([id, v]) => ({ id, label: v.label, items: v.items.sort((a, b) => {
      const pa = localStorage.getItem(`pi:pinned:${a.id}:${a.role}:${a.seq}`) === "1";
      const pb = localStorage.getItem(`pi:pinned:${b.id}:${b.role}:${b.seq}`) === "1";
      return (Number(pb) - Number(pa)) || b.updatedAt.localeCompare(a.updatedAt);
    }) })).sort((a, b) => {
      const latest = (x: typeof a) => Math.max(...x.items.map((c) => Date.parse(c.updatedAt) || 0));
      return latest(b) - latest(a);
    });
  }, [shownConvs, aliasMap]);
  const [liveTool, setLiveTool] = useState("");
  // ask_user：agent 弹给用户的问题（右下角卡片，选项/自定义输入，答案 POST /ask）
  const pendingUserRef = useRef<{ text: string } | null>(null); // ponytail: 乐观用户消息（queued 期间 kernel 历史未写，轮询时保留）
  const [turnElapsed, setTurnElapsed] = useState(0);
  const [busyMap, setBusyMap] = useState<Record<string, boolean>>({}); // ponytail: per-key 生成状态，切会话不丢
  const turnStartRef = useRef(Date.now());
  useEffect(() => { if (busy) turnStartRef.current = Date.now(); }, [busy, ticket?.id, role]);
  const [ask, setAsk] = useState<{ id: string; question: string; options: string[]; detail?: string; expiresAt?: number; expired?: boolean } | null>(null);
  const [askText, setAskText] = useState("");
  const [, setAskTick] = useState(0); // C2: 倒计时每秒重绘
  useEffect(() => { if (!ask || ask.expired || !ask.expiresAt) return; const iv = setInterval(() => setAskTick((n) => n + 1), 1000); return () => clearInterval(iv); }, [ask?.id, ask?.expired, ask?.expiresAt]);
  const [liveText, setLiveText] = useState("");
  const deltaBuf = useRef("");
  const [queue, setQueue] = useState<{ id: string; text: string }[]>([]);
  const handleImgFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]; if (!f) return;
    const rd = new FileReader();
    rd.onload = () => setImgPreview(String(rd.result));
    rd.readAsDataURL(f); e.target.value = "";
  };
  const [imgPreview, setImgPreview] = useState<string>("");
  const [stageArts, setStageArts] = useState<{ stage: string; verdict?: string; reply?: string; at: string }[]>([]);
  const [artExpanded, setArtExpanded] = useState<Record<string, boolean>>({}); // C7: 产物展开全文
  useEffect(() => {
    if (!ticket?.id) { setStageArts([]); return; }
    api<Record<string, { verdict?: string; reply?: string; at: string }>>(`/artifacts?id=${encodeURIComponent(ticket.id)}`).then((d) => {
      setStageArts(Object.entries(d).filter(([, a]) => a.reply).map(([stage, a]) => ({ stage, verdict: a.verdict, reply: a.reply, at: a.at })).sort((a, b) => b.at.localeCompare(a.at)));
    }).catch(() => setStageArts([]));
  }, [ticket?.id, ticket?.stage]);
  const [ctxUsage, setCtxUsage] = useState<{ tokens: number | null; contextWindow: number; percent: number | null } | null>(null);
  const [esEpoch, setEsEpoch] = useState(0);
  const [sseDown, setSseDown] = useState(false); // C8: 断线横幅
  // ponytail: 统一轮询——busy 3s 拉 history+queue+ctx，idle 10s 只拉 history（替代原来 3 个独立定时器）
  useEffect(() => {
    if (!ticket?.id) { setQueue([]); return; }
    const tick = async () => {
      const base0 = `id=${encodeURIComponent(ticket.id)}&role=${role}${curSeq > 1 ? `&seq=${curSeq}` : ""}`;
      api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string; model?: string } }>(`/history?${base0}`).then((d) => {
        setHistory((() => {
                const msgs = d.msgs ?? [];
                const pu = pendingUserRef.current;
                if (!pu) return msgs;
                if (msgs.some((m) => m.who === "你" && m.text === pu.text)) { pendingUserRef.current = null; return msgs; }
                return [...msgs, { who: "你", text: pu.text } as any];
              })());
        if (d.streaming) { setBusy(true); setThinkBuf(d.streaming.text); if (d.streaming.model) setActiveModel(d.streaming.model); }
        else setBusy(false);
      }).catch(() => {}); // C3: 轮询静默——断连由 C8 横幅提示
      if (busy) {
        api<{ id: string; text: string }[]>(`/queue?${base0}`).then(setQueue).catch(() => {}); // C3: 轮询静默
        api<{ tokens: number | null; contextWindow: number; percent: number | null }>(`/context?${base0}`).then((u) => setCtxUsage((prev) => (u.tokens === 0 && prev?.tokens ? { ...u, tokens: prev.tokens } : u))).catch(() => {}); // C3: 轮询静默
      } else setQueue([]);
    };
    tick();
    const iv = setInterval(tick, busy ? 3000 : 10000);
    return () => clearInterval(iv);
  }, [ticket?.id, role, busy, curSeq]);
  useEffect(() => {
    const es = new EventSource(base + "/events");
    es.onmessage = (ev) => { setSseDown(false); try { const d = JSON.parse(ev.data); if (d.key) { if (["model", "tool", "thinking", "delta", "retry"].includes(d.type)) setBusyMap((m) => ({ ...m, [d.key]: true })); if (d.type === "done" || d.type === "error") setBusyMap((m) => ({ ...m, [d.key]: false })); } const mine = activeKey.current; if (d.key && mine && d.key !== mine && !(d.key === mine.split("#")[0] && !mine.includes("#"))) return; if (["model", "tool", "thinking", "delta", "retry"].includes(d.type)) setBusy(true); if (d.type === "model") setActiveModel(`${d.provider}/${d.model}${d.thinking ? ` · ${d.thinking}` : ""}`); if (d.type === "tool") setLiveTool(`${d.name} ${String(JSON.stringify(d.args ?? {})).slice(0, 90)}`); if (d.type === "thinking") { setThinkBuf((b) => (b + d.text).slice(-600)); setLiveText(""); } if (d.type === "delta") { deltaBuf.current += d.text; setLiveText(deltaBuf.current.slice(-2000)); } if (d.type === "retry") { setLiveTool(`重试 ${d.attempt}/${d.maxAttempts} · ${Math.round((d.delayMs ?? 0) / 1000)}s · ${String(d.message).slice(0, 60)}`); } if (d.type === "queue") { setBusy(true); setLiveTool(`⏳ 模型并发已满，排队中（第 ${d.position} 位）——前序任务完成后自动开始`); } if (d.type === "yunxiao-draft") window.dispatchEvent(new Event("pi:yunxiao")); if (d.type === "ask") { if (d.event === "new") setAsk({ id: d.id, question: d.question, options: d.options ?? [], detail: d.detail, expiresAt: d.expiresAt, expired: false }); else setAsk((a) => (a && a.id === d.id ? { ...a, expired: true } : a)); } if (d.type === "error") onError(d.message); if (d.type === "done") { setBusy(false); setLiveTool(""); setThinkBuf(""); setLiveText(""); deltaBuf.current = ""; const [hid, hrest] = activeKey.current.split(":"); const [hrole, hseq] = hrest.split("#"); api<{ msgs: { who: string; text: string }[] }>(`/history?id=${encodeURIComponent(hid)}&role=${hrole}${hseq ? `&seq=${hseq}` : ""}`).then((r) => setHistory(r.msgs ?? [])).catch((e: any) => onError(e.message)); } } catch {} }; // C2: ask 事件——超时灰化不静默（new/expired）
    es.onerror = () => { setSseDown(true); es.close(); setTimeout(() => setEsEpoch((n) => n + 1), 3000); }; // ponytail: 3s 定时重连；C8 断线期间挂横幅
    return () => es.close();
  }, [esEpoch]);
  useEffect(() => {
    const pull = () => api<ModelGroup[]>("/models").then(setGroups).catch((e: any) => onError(e.message));
    pull();
    window.addEventListener("pi:refresh", pull);
    return () => window.removeEventListener("pi:refresh", pull);
  }, []);
  useEffect(() => {
    if (!groups.length) return;
    // 优先级：用户手选（localStorage）> 全局默认（settings.json）> 角色模型——刷新/切会话不丢手动选择
    const userPick = localStorage.getItem("pi:model");
    api<{ defaultProvider: string; defaultModel: string; defaultThinkingLevel?: string }>("/settings").then((s) => {
      const [wantedId, wantedLevel = "high"] = userPick
        ? [userPick.split("/")[1] ?? userPick, "high"]
        : s.defaultModel ? [s.defaultModel, s.defaultThinkingLevel || "high"] : (roles[role]?.model ?? "glm-5.2:high").split(":");
      const provHint = userPick ? userPick.split("/")[0] : s.defaultProvider;
      const all = groups.flatMap((g) => g.models.map((m) => ({ ...m, provider: g.provider })));
      const hit = all.find((m) => m.id === wantedId && (!provHint || m.provider === provHint))
        ?? all.find((m) => `${m.provider}/${m.id}` === `${provHint}/${wantedId}`)
        ?? { ...all[0], provider: groups[0].provider };
      setModelRef(`${hit.provider}/${hit.id}`);
      setThinking(hit.levels.includes(wantedLevel) ? wantedLevel : hit.levels.includes("high") ? "high" : hit.levels[hit.levels.length - 1]);
    }).catch((e: any) => onError(e.message));
  }, [groups, role, roles]);
  const curModel = groups.flatMap((g) => g.models.map((m) => ({ ...m, provider: g.provider }))).find((m) => `${m.provider}/${m.id}` === modelRef);
  const send = async () => {
    if (!ticket || (!message.trim() && !imgPreview)) return;
    const q = message; let queued = false;
    setMessage(""); setImgPreview(""); if (draftKey.current) localStorage.removeItem(`pi:draft:${draftKey.current}`); setBusy(true);
    // ponytail: /clear 特殊路径——kernel 换线+旧行挪 archive；UI 切 seq 清屏
    if (q.trim() === "/clear" || q.trim() === "/clear --history") {
      try {
        const r = await api<{ cleared: boolean; seq: number }>("/prompt", { id: ticket.id, role, message: q, seq: curSeq || undefined });
        if (r.cleared) { setHistory([]); setCurSeq(r.seq); setThinkBuf(""); localStorage.setItem("pi:lastConvClear", `${ticket.id}:${role}`); }
      } catch (e: any) { onError(e.message); }
      setBusy(false); refreshConvs();
      return;
    }
    // 乐观显示用户消息；queued 时 kernel 不写 history → 等 drain 发送后 5s 轮询 /history 自动出现
    setHistory((h) => [...h, { who: "你", text: q, image: imgPreview || undefined }]);
    try {
      const r = await api<{ reply: string; queued?: boolean }>("/prompt", { id: ticket.id, role, message: q, thinking, model: modelRef || undefined, image: imgPreview || undefined, seq: curSeq || undefined });
      queued = Boolean(r.queued);
    } catch (e: any) { onError(e.message); setBusy(false); }
    finally {
      // async 模式：busy 保持 true（打点动画即"思考中"），由 SSE done 或轮询 streaming 结束清除
      refreshConvs();
    }
  };
  const cfg = roles[role];
  const renameWorktree = async () => {
    if (!ticket) return;
    const repoPath = `~/.pi/workspaces/projects/${ticket.project ?? project}/repo`;
    const candidates = [...new Set([repoPath, ...Object.values(stateTickets).filter((t) => t.worktree && (t.project ?? project) === (ticket.project ?? project)).map((t) => t.worktree!), ticket.worktree ?? ""].filter(Boolean))];
    const custom = await uiPick("设置工作区（worktree）", [...candidates.map((c) => ({ value: c, label: c })), { value: "__custom__", label: "手动输入路径…" }]);
    if (custom === null) return;
    let w = custom;
    if (custom === "__custom__") { const v = await uiPrompt("worktree 路径", ticket.worktree ?? ""); if (!v?.trim()) return; w = v.trim(); }
    try { await api("/pin", { id: ticket.id, worktree: w, project: ticket.project }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  return <section className="page chat-layout"><aside className="conv-panel" style={{width:"var(--conv-w,300px)"}}><div className="conv-head"><button className="primary" onClick={() => newConversation()}>+ 新对话</button><input aria-label="搜索会话" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索会话…"/></div><div className="conv-list">{!convsReady && !convGroups.length ? <p className="empty" style={{padding:12}}>加载中…</p> : !convGroups.length ? <p className="empty" style={{padding:12}}>暂无会话，点上方「+ 新对话」</p> : convGroups.map((grp, gi) => <details className="conv-group" key={grp.id} open={gi === 0}>
      <summary className="conv-group-head"><span className="conv-folder" aria-hidden="true"/><strong>{grp.label}</strong><em>{(() => { const u = grp.items.filter((c) => { const k = `pi:seen:${c.id}:${c.role}:${c.seq}`; const seen = localStorage.getItem(k); return (!seen || c.updatedAt > seen) && c.count > 0; }).length; return u > 0 ? `${u} 未读` : relativeAge(grp.items[0]?.updatedAt); })()}</em><button className="conv-group-del" title="删除整组会话（移入回收站）" onClick={(e) => { e.stopPropagation(); deleteConvGroup(grp.label, grp.items); }}>🗑</button></summary>
      <div className="conv-group-items">{grp.items.map((c) => { const active = ticket?.id === c.id && role === c.role && curSeq === c.seq; const busyNow = busyMap[`${c.id}:${c.role}`] || busyMap[`${c.id}:${c.role}#${c.seq}`]; const isNew = (() => { const k = `pi:seen:${c.id}:${c.role}:${c.seq}`; const seen = localStorage.getItem(k); return (!seen || c.updatedAt > seen) && c.count > 0; })(); return <div className="conv-row" key={`${c.id}:${c.role}:${c.seq}`}>{isNew && <u className="new-dot" title="有新回复"/>}{busyNow && <u className="busy-dot" title="生成中"/>}<button className={active ? "conv-item active" : "conv-item"} onClick={() => openConv(c)} onDoubleClick={(e) => { e.stopPropagation(); renameConversation(c); }} title={`${c.title ?? `${aliasMap[c.id] ?? c.id}${c.seq > 1 ? ` #${c.seq}` : ""}`}（双击重命名）`}><span className="conv-copy"><strong>{c.title ?? `${aliasMap[c.id] ?? c.id}${c.seq > 1 ? ` #${c.seq}` : ""}`}</strong></span><em className="conv-age">{relativeAge(c.updatedAt)}</em></button><button className="conv-pin" aria-label={`置顶 ${c.id} #${c.seq}`} onClick={() => togglePin(c)}>{isPinned(c) ? "★" : "☆"}</button><button className="conv-delete" aria-label={`删除 ${c.id} #${c.seq}`} onClick={() => deleteConv(c)}>×</button></div>; })}</div></details>)}</div>
      {trash.length > 0 && <details className="trash-panel"><summary>🗑 回收站 ({trash.length})</summary>
        {trash.map((x) => <div className="trash-row" key={x.file}><span>{x.id} · {x.role} #{x.seq}</span><button onClick={() => restoreConv(x.file)}>恢复</button><button className="ws-add" title="彻底删除" onClick={() => purgeConv(x.file)}>×</button></div>)}
      </details>}<div className="conv-resizer" onPointerDown={(e) => { const panel = document.querySelector(".conv-panel") as HTMLElement; const startX = e.clientX; const startW = panel.getBoundingClientRect().width; const move = (ev: PointerEvent) => { const w = Math.min(560, Math.max(220, startW + ev.clientX - startX)); panel.style.setProperty("--conv-w", `${w}px`); localStorage.setItem("pi:conv-w", String(w)); }; const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); }; window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); }}/></aside><div className="chat-main">{sseDown && <div className="sse-banner" role="status">⚠ 连接中断，正在重连 kernel…（期间界面不更新，操作会报错）</div>}<div className="chat-meta"><code>{ticket ? (aliasMap[ticket.id] ?? ticket.id) : "未选择工单"}</code>{ticket && busyList.includes(ticket.id) && <span className="pill warn" title="该工单有角色正在执行（可能在别的对话/看板触发）">⟳ 执行中</span>}<span>{ticket ? STAGE_NAME[ticket.stage] : "历史会话"}</span>{activeModel && <span role="button" title="点击修改当前模型的上下文长度（写入供应商配置）" style={{cursor:"pointer"}} onClick={async () => { if (!curModel) return; const prov = activeModel.split("/")[0]; const v = await uiPrompt(`修改 ${activeModel} 上下文长度（tokens）`, String(curModel.contextWindow ?? "")); if (v === null) return; try { const pv = await api<Provider[]>("/providers"); const p = pv.find((x) => x.name === prov); if (!p) throw new Error(`内置供应商 ${prov} 的上下文由 pi 注册表定义，请在供应商页自定义`); await api("/providers", { name: prov, baseUrl: p.baseUrl, api: p.api, models: p.models.map((x) => x.id === curModel.id ? { ...x, contextWindow: Number(v) || undefined } : x) }); } catch (e: any) { onError(e.message); } }}>{activeModel}{curModel?.contextWindow ? ` · ${(curModel.contextWindow/1000)}k ctx` : ""}</span>}<small className="wt-link" onClick={renameWorktree} title="点击设置工作区">{ticket ? (ticket.worktree ?? "⚠ 未钉 worktree，点击设置") : "从左侧选择历史，或先去工作流选择工单"}</small></div><div className="messages" ref={msgsRef} onScroll={(e) => { const el = e.currentTarget; setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 60); }}>{!history.length && <div className="hero-empty"><b>从当前阶段继续</b><span>角色只能使用右侧列出的工具，cwd 已钉定。</span></div>}{stageArts.length > 0 && <div className="stage-arts">{stageArts.map((sa) => <details className="stage-art" key={sa.stage} open={sa.stage === ticket?.stage}><summary>{sa.verdict ? <span className={`verdict-badge ${sa.verdict === "PASS" ? "pass" : "fail"}`}>{sa.verdict}</span> : "📄"} {STAGE_NAME[sa.stage as Stage] ?? sa.stage} 产物 <em>{new Date(sa.at).toLocaleString()}</em></summary><pre>{artExpanded[sa.stage] ? (sa.reply ?? "") : (sa.reply ?? "").slice(0, 1500)}{(sa.reply ?? "").length > 1500 && <button className="art-expand" onClick={(e) => { e.stopPropagation(); setArtExpanded((m) => ({ ...m, [sa.stage]: !m[sa.stage] })); }}>{artExpanded[sa.stage] ? "收起" : "展开全文"}</button>}</pre></details>)}</div>}{history.map((m, i) => m.who === "system" ? <div className="sys-note" key={i}>{m.text}</div> : <div className={m.who === "你" || m.who === "user" ? "message mine" : "message"} key={i}><strong>{m.who === "user" ? "你" : m.who}</strong>{(m as any).image && <img src={(m as any).image} className="msg-img"/>}{m.who === "user" ? <pre>{stripMemoryBlock(m.text)}</pre> : <div className="md-body" dangerouslySetInnerHTML={{ __html: renderMd(stripMemoryBlock(m.text)) }}/>}</div>)}{busy && <div className="live-block">{liveText && <div className="message"><strong>assistant</strong><pre>{liveText}▍</pre></div>}{(thinkBuf || liveTool) && <details open={!!liveText} className="think-box"><summary>{liveTool ? `工具 ${liveTool.split(" ")[0]}` : "思考中…"}</summary>{thinkBuf && <pre>{thinkBuf}</pre>}</details>}{!thinkBuf && !liveTool && !liveText && <div className="typing"><i/><i/><i/></div>}{busy && <span className="turn-elapsed">{(() => { const s = Math.floor((Date.now() - turnStartRef.current) / 1000); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s/60)} 分 ${s%60} 秒` : `${Math.floor(s/3600)} 小时 ${Math.floor(s%3600/60)} 分`; })()}</span>}</div>}</div>{queue.length > 0 && <div className="queue-card">
  <div className="queue-head"><span>⏳ 消息队列</span><em>{queue.length}</em></div>
  <div className="queue-list">{queue.map((qm, i) => <div className="queue-row" key={qm.id}>
    <i>{i + 1}</i>
    <span>{qm.text.slice(0, 40)}</span>
    <div className="queue-ops">
      <button className="steer-btn" title="立即插入当前对话（当前轮工具调用结束即送达，不等整个任务完成）" onClick={() => api("/prompt", { id: ticket!.id, role, message: qm.text, steer: true, msgId: qm.id }).then(() => setQueue((q) => q.filter((x) => x.id !== qm.id))).catch((e: any) => onError(e.message))}>⚡</button><button title="移到最前" disabled={i === 0} onClick={() => api("/queue/move", { id: ticket!.id, role, msgId: qm.id }).then(() => setQueue((q) => { const n = [...q]; const [m] = n.splice(i, 1); n.unshift(m); return n; })).catch((e: any) => onError(e.message))}>↑</button>
      <button title="移除" aria-label={`移除排队消息 ${qm.id}`} onClick={() => fetch(base + "/queue", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: ticket!.id, role, msgId: qm.id }) }).then(() => setQueue((q) => q.filter((x) => x.id !== qm.id))).catch((e: any) => onError(e.message))}>×</button>
    </div>
  </div>)}
  </div></div>}
{!atBottom && <button className="scroll-bottom-btn" title="滚动到底部" onClick={() => scrollToBottom()}>↓</button>}<div className="composer"><div className="composer-card"><div className="input-top-bar">{(() => {
              const cw = ctxUsage?.contextWindow || curModel?.contextWindow || 0;
              const used = ctxUsage?.tokens ?? 0;
              const edit = async () => {
                if (!curModel) return;
                const prov0 = activeModel?.split("/")[0] || curModel.provider;
                if (!prov0) return;
                const v = await uiPrompt(`编辑 ${activeModel} 上下文长度（tokens）`, String(curModel.contextWindow ?? ""));
                if (v === null) return;
                try {
                  const pv = await api<Provider[]>("/providers");
                  const pr = pv.find((x) => x.name === prov0);
                  if (!pr) throw new Error("内置供应商由 pi 注册表定义");
                  await api("/providers", { name: prov0, baseUrl: pr.baseUrl, api: pr.api, models: pr.models.map((x) => x.id === curModel.id ? { ...x, contextWindow: Number(v) || undefined } : x) });
                  window.dispatchEvent(new Event("pi:refresh"));
                  api<{ tokens: number | null; contextWindow: number; percent: number | null }>(`/context?id=${encodeURIComponent(ticket!.id)}&role=${role}${curSeq > 1 ? `&seq=${curSeq}` : ""}`).then((u) => setCtxUsage((prev) => (u.tokens === 0 && prev?.tokens ? { ...u, tokens: prev.tokens } : u))).catch((e: any) => onError(e.message));
                } catch (e: any) { onError(e.message); }
              };
              if (!cw) return <span className="ctx-usage" title="发送首条消息后显示用量；点击预设模型上下文长度" style={{ cursor: "pointer" }} onClick={edit}>ctx 待统计</span>;
              const pct = Math.min(100, (used / cw) * 100);
              const tier = pct > 80 ? " danger" : pct > 60 ? " warn" : "";
              const fmt = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : `${(n / 1000).toFixed(1)}k`;
            return <span className={`ctx-usage${tier}`} title={pct > 85 ? "上下文接近上限——建议点「+ 新对话」开新时间线（上下文重置）" : "点击编辑上下文长度"} style={{ cursor: "pointer" }} onClick={edit}>{fmt(used)} / {fmt(cw)} · 剩余 {fmt(cw-used)}</span>;
            })()}<span className="context-bar"><i className={(() => { const pct = ctxUsage?.percent ?? 0; return pct > 80 ? "danger" : pct > 60 ? "warn" : ""; })()} style={{ width: `${Math.min(100, ctxUsage?.percent ?? 0)}%` }}/></span></div><textarea disabled={!ticket} value={message} onChange={(e) => setMessage(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} onPaste={(e) => { const items = Array.from(e.clipboardData?.items ?? []); const img = items.find((i) => i.type.startsWith("image/")); if (img) { e.preventDefault(); const f = img.getAsFile(); if (!f) return; const rd = new FileReader(); rd.onload = () => setImgPreview(String(rd.result)); rd.readAsDataURL(f); } }} placeholder="输入消息... (Enter 发送，Shift+Enter 换行，可粘贴图片)" rows={1}/>{imgPreview && <div className="img-preview"><img src={imgPreview} alt="粘贴的图片预览"/><button aria-label="移除图片" onClick={() => setImgPreview("")}>×</button></div>}<div className="composer-tools"><select aria-label="模型" value={modelRef} onChange={(e) => { setModelRef(e.target.value); localStorage.setItem("pi:model", e.target.value); const g2 = groups.flatMap((x) => x.models.map((m) => ({ ...m, provider: x.provider }))).find((m) => `${m.provider}/${m.id}` === e.target.value); const lv = g2?.levels ?? ["high"]; setThinking(lv.includes("high") ? "high" : lv[lv.length - 1]); }} className="think-select">{groups.map((g) => <optgroup key={g.provider} label={g.provider}>{g.models.map((m) => <option key={m.id} value={`${g.provider}/${m.id}`}>{m.name}</option>)}</optgroup>)}</select><select aria-label="思考级别" value={thinking} onChange={(e) => setThinking(e.target.value)} className="think-select">{(curModel?.levels ?? ["high"]).map((x) => <option key={x} value={x}>{x === "off" ? "思考关" : x}</option>)}</select>{busy && <button className="stop-btn" onClick={stop}>停止</button>}<button className="send-btn" disabled={!ticket || (!message.trim() && !imgPreview)} onClick={send} aria-label={busy ? "插话排队" : "发送"} title={busy ? "插话：本轮完成后自动送达" : "发送（Enter）"}>{busy ? "⇥" : "↑"}</button></div></div></div></div>
    {ask && <div className={`gate-float ask-card${ask.expired ? " expired" : ""}`} style={{ bottom: 64 }}>
      <div className="gate-float-head"><span className="gate-dot" aria-hidden="true"/>Agent 请你确认{ask.expired && <em className="ask-expired-note">已超时，已按拒绝处理</em>}<button className="toast-x" aria-label="关闭" onClick={() => setAsk(null)}>×</button></div>
      <div className="gate-float-body" style={{ color: "var(--accent)", whiteSpace: "pre-wrap" }}>{ask.question}</div>
      {ask.detail && <pre className="ask-detail">{ask.detail}</pre>}
      {!ask.expired && ask.expiresAt && (() => { const remain = Math.max(0, Math.ceil(((ask.expiresAt as number) - Date.now()) / 1000)); const pct = Math.max(0, Math.min(100, Math.round((remain / 90) * 100))); return <div className="ask-countdown" title="90 秒内不答复将自动按拒绝处理"><i style={{ width: pct + "%" }}/>剩 {remain}s 自动拒绝</div>; })()}
      {ask.options.length > 0 && <div className="ask-opts">{ask.options.map((o) => <button key={o} className="ask-opt" disabled={ask.expired} onClick={() => { api("/ask", { id: ask.id, answer: o }).then(() => setAsk(null)).catch((e: any) => onError(e.message)); }}>{o}</button>)}</div>}
      {!ask.expired && <div className="ask-input-row"><input value={askText} onChange={(e) => setAskText(e.target.value)} placeholder="自定义答案…" onKeyDown={(e) => { if (e.key === "Enter" && askText.trim()) { api("/ask", { id: ask.id, answer: askText.trim() }).then(() => { setAsk(null); setAskText(""); }).catch((err: any) => onError(err.message)); } }}/><button className="primary" disabled={!askText.trim()} onClick={() => { api("/ask", { id: ask.id, answer: askText.trim() }).then(() => { setAsk(null); setAskText(""); }).catch((err: any) => onError(err.message)); }}>发送</button></div>}
    </div>}
    <aside className="role-panel"><h3>执行角色</h3><select value={role} onChange={(e) => setRole(e.target.value)}>{Object.entries(roles).map(([k, v]) => <option value={k} key={k}>{v.displayName}</option>)}</select>{cfg && <><label>边界</label><div className="chips">{cfg.tools.map((t) => { const nm = typeof t === "string" ? t : t.name; const ask = typeof t === "object" && t.ask; return <code key={nm}>{nm}{ask ? " ?" : ""}</code>; })}</div><label>工作目录</label><p className="path">{cfg.cwd}</p><label>模式</label><p>{cfg.readOnly ? "只读" : "可写（受阶段门控）"}</p></>}</aside>
  </section>;
}



// 知识库页：读当前 workspace 的 knowledge/_index.md，点条目→列目录 md→点文件→弹窗看全文。路径解析在 kernel（repo 根自适应该项目）。





