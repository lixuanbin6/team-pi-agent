import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { uiConfirm, uiPrompt, uiPick } from "./ui";
import type { State, Role, Workspace, Provider } from "./ui";
import { apiSafe, type ToastAction, type ToastLevel } from "./lib";
import "./style.css";
import { Schedule, MemoryPanel, KnowledgePanel, McpPanel, Providers, SkillsPanel } from "./panels";
import { RolesPanel } from "./roles-panel";
import { WecomChannelPanel } from "./wecom-channel-panel";
import "./provider-form.css";
import { Board } from "./components/Board";
import { Chat } from "./components/Chat";
import { useToasts, Toasts } from "./components/Toasts";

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
  // 复制委托挂 App 根组件（常驻）：此前错放 Board 组件——对话 tab 下 Board 未挂载，点击永远无响应
  useEffect(() => {
    const onClick = async (e: MouseEvent) => {
      const btn = (e.target as HTMLElement).closest(".copy-btn") as HTMLElement | null;
      if (!btn) return;
      e.stopPropagation();
      const src = btn.closest(".code-wrap")?.querySelector("pre") ?? btn.closest(".md-wrap")?.querySelector(".md-body");
      const text = (src?.textContent ?? "").trim();
      if (!text) { notify("没有可复制的内容", "warn"); return; }
      try { await navigator.clipboard.writeText(text); notify(btn.getAttribute("data-copy-msg") ?? "已复制", "info"); }
      catch { notify("复制失败（剪贴板不可用）", "warn"); }
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);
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
  const [gate, setGate] = useState<{ pending: boolean; tool: string | null; subject: string | null; until: number; src?: string }>({ pending: false, tool: null, subject: null, until: 0 });
  useEffect(() => {
    const pull = () => apiSafe<{ pending: boolean; tool: string | null; subject: string | null; until: number; src?: string }>("/yunxiao/state", undefined, { silent: true }).then((g) => { if (g) setGate(g); }); // C3: 10s 轮询静默——断连由 C8 横幅提示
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
      // ponytail: 续跑路由到草稿来源会话（gate.src），不是当前选中——弹窗是全局的，你在别的对话里点确认也回对对话
      const [srcId, srcRole] = (ok ? gate.src || "" : "").split(":");
      const target = srcId || selected;
      const devBusy = (state.busy ?? []).includes(target);
      if (ok && target && !devBusy) api("/prompt", { id: target, role: srcRole || "developer", message: "云效写窗口已放行（10 分钟内无需再等确认），继续创建刚才被拦截的父任务与子任务，完成后回报工单号。" }).catch((e: any) => onError(e.message));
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
