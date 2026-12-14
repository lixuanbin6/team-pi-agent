import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { uiConfirm } from "./ui";
import type { State, Role, Workspace, Provider } from "./ui";
import { apiSafe, type ToastAction, type ToastLevel } from "./lib";
import "./style.css";
import { Board } from "./components/Board";
import { ProjectModal } from "./components/ProjectModal";
import { AppContext, type AppCtx } from "./state/AppContext";
import { Chat } from "./components/Chat";
import { ConvsPage } from "./components/ConvsPage";
import { SettingsCenter } from "./components/SettingsCenter";
import { CmdK } from "./components/CmdK";
import { useToasts, Toasts } from "./components/Toasts";
import { Ico } from "./components/icons";
import { startSSE, onSSE, onSseDown } from "./lib/sse";
import { getTheme, toggleTheme, type Theme } from "./theme";
import { useUi } from "./stores/ui";
import { useAuth, UNAUTHORIZED_EVENT } from "./stores/auth";
import { useTicketStore } from "./stores/ticket";
import { useConfigStore } from "./stores/config";
import { useChatStore } from "./stores/chat";
import { NAV, SETTINGS_SECTIONS, type Tab } from "./nav";
import { LoginPage } from "./components/LoginPage";
import { AuditModal } from "./features/audit";
import { CapabilityMatrixModal } from "./features/capabilities";

// tab 与 URL hash 双向同步：刷新/前进后退/分享链接都停在当前菜单（#/chat 等）
const TAB_IDS = NAV.map((n) => n.id);
const tabFromHash = (): Tab => {
  const h = location.hash.replace(/^#\/?/, "") as Tab;
  return TAB_IDS.includes(h) ? h : "board";
};

export default function App() {
  // —— v8-P3 四店（ui / ticket / config / chat）——
  const { tab, setTab, sidebarCollapsed, setSidebarCollapsed, kbdHelp, setKbdHelp, settingsSec, setSettingsSec } = useUi();
  const state = useTicketStore((s) => s.state);
  const selected = useTicketStore((s) => s.selected);
  const setSelected = useTicketStore((s) => s.setSelected);
  const agents = useTicketStore((s) => s.agents);
  const setAgents = useTicketStore((s) => s.setAgents);
  const pullState = useTicketStore((s) => s.pullState);
  const roles = useConfigStore((s) => s.roles);
  const setRoles = useConfigStore((s) => s.setRoles);
  const ws = useConfigStore((s) => s.ws);
  const setWs = useConfigStore((s) => s.setWs);
  const needSetup = useConfigStore((s) => s.needSetup);
  const setNeedSetup = useConfigStore((s) => s.setNeedSetup);
  const setSseDown = useChatStore((s) => s.setSseDown);
  const sseDown = useChatStore((s) => s.sseDown); // 任务2：断连横幅从 Chat 提升到 App 根组件——任意页断连都可见，恢复即消失
  // TEAM-DEPLOY A1：登录态（token 在 localStorage；401 全局拦截 → 登录页；TEAM_PI_AUTH=off 永无 401 → 永不出现）
  const operator = useAuth((s) => s.operator);
  const authRequired = useAuth((s) => s.authRequired);
  const setAuthRequired = useAuth((s) => s.setAuthRequired);
  const [auditOpen, setAuditOpen] = useState(false);
  const [capsOpen, setCapsOpen] = useState(false);

  const [roleHack, setRoleHack] = useState(""); // 看板跳对话时指定角色（提交审查→reviewer）
  const [projModal, setProjModal] = useState(false);
  const [theme, setThemeState] = useState<Theme>(() => getTheme()); // U1：顶栏亮暗切换（localStorage 持久化，见 theme.ts）
  const { toasts, notify, dismiss, toggle } = useToasts();
  const setTabAndHash = (t: Tab) => { if (t !== tabFromHash()) location.hash = `/${t}`; setTab(t); };
  // U3 设置中心：分区切换同步归一化 hash 为 #/settings（深链 #/providers 等首次载入仍可落对应分区）
  const goToSettings = (s: Parameters<typeof setSettingsSec>[0]) => { setSettingsSec(s); if (tab !== "settings") setTabAndHash("settings"); else if (location.hash.replace(/^#\/?/, "") !== "settings") location.hash = "/settings"; };

  useEffect(() => {
    const onHash = () => setTab(tabFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [setTab]);

  // PC-1：插件 notify（ctx.ui.notify → kernel plugin-notify 帧 → useStream 派发 window 事件）→ 现有 toast
  useEffect(() => {
    const onPluginNotify = (e: Event) => {
      const d = (e as CustomEvent).detail ?? {};
      notify(String(d.message ?? ""), d.level === "error" || d.level === "warn" ? d.level : "info");
    };
    window.addEventListener("pi:plugin-notify", onPluginNotify);
    return () => window.removeEventListener("pi:plugin-notify", onPluginNotify);
  }, [notify]);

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
  }, [notify]);
  const onError = (m: string, level: ToastLevel = "error", action?: ToastAction) => notify(m, level, action);

  const refresh = (reset = false) => Promise.all([api<State>("/state"), api<Record<string, Role>>("/roles"), api<Workspace>("/workspaces")]).then(([s, r, w]) => {
    useTicketStore.getState().setState(s);
    useTicketStore.getState().setLoaded(true); // 任务1：首拉完成，列表/看板才允许出「暂无工单」空态
    useTicketStore.getState().setLoadError(null);
    setRoles(r); setWs(w);
    // 记住用户上次操作的工单（localStorage），刷新后恢复；仅在无记录/reset 时取第一个
    const last = localStorage.getItem("pi:lastTicket") ?? "";
    const candidates = Object.keys(s.tickets).filter((k) => !k.startsWith("sched:") && (s.tickets[k].project ?? w.current) === w.current);
    const cur = useTicketStore.getState().selected;
    if (reset || (!cur && !(last && s.tickets[last]))) setSelected(candidates[0] ?? "");
    else if (last && s.tickets[last] && candidates.includes(last)) setSelected(last);
  }).catch((e) => { useTicketStore.getState().setLoadError(String(e?.message ?? e)); onError(e.message); }); // 任务1：首拉失败显示错误而非空态

  useEffect(() => { if (selected) localStorage.setItem("pi:lastTicket", selected); }, [selected]);
  useEffect(() => { refresh(); // eslint-disable-line react-hooks/exhaustive-deps
  }, []);
  // v8-P1 + P3：全局 SSE 单例——done/推进/云效回流轻拉 /state（getState 直写，不吃闭包 selected）
  // TEAM-DEPLOY A4 / FE-BE P3：claim / contract-stale / notice 事件即时拉 /state（徽标即时刷新）
  useEffect(() => {
    startSSE();
    const off = onSSE((d) => {
      if (d.type === "done" || d.type === "yunxiao-draft" || d.type === "yunxiao-sync") pullState();
      if (d.type === "yunxiao-draft") window.dispatchEvent(new Event("pi:yunxiao"));
      if (d.type === "contract-stale") { pullState(); notify(String(d.message ?? "契约已更新"), "warn"); } // 契约变更打标：即时刷看板徽标 + 提醒
      // G-1 部署编排：发布触发 / 终态事件即时刷看板发布徽标（stage 不动，只刷 Ticket.deploy）
      if (d.type === "deploy") pullState();
      if (d.type === "deploy-done") {
        pullState();
        notify(`发布${d.state === "success" ? "成功" : d.state === "failure" ? "失败" : "状态未知"}：${String(d.ticket ?? "")}${d.detail ? ` —— ${String(d.detail).slice(0, 120)}` : ""}`, d.state === "failure" ? "warn" : "info");
      }
      if (d.type === "notice") notify(String(d.message ?? ""), "info"); // G7：升级提醒等（只提醒不自动动）
    });
    const offDown = onSseDown(setSseDown);
    return () => { off(); offDown(); };
  }, [pullState, setSseDown]); // eslint-disable-line react-hooks/exhaustive-deps

  // A1：任一请求 401 → 登录页（登录成功 location.reload() 全量重挂，SSE/轮询/store 全部带新 token 重建）
  useEffect(() => {
    const on401 = () => setAuthRequired(true);
    window.addEventListener(UNAUTHORIZED_EVENT, on401);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, on401);
  }, [setAuthRequired]);
  const onLoggedIn = () => { location.reload(); }; // 干净重建：SSE、轮询、缓存全部带新 token 重来（登录是低频一次性动作）

  // v7-O4 并发仪表（5s 兜底轮询；SSE 不覆盖 /agents）
  useEffect(() => {
    const pull = () => apiSafe<{ slots: { used: number; max: number }; waiters: number }>("/agents", undefined, { silent: true }).then(setAgents);
    pull(); const iv = setInterval(pull, 5000); return () => clearInterval(iv);
  }, [setAgents]);
  useEffect(() => { api<Provider[]>("/providers").then((ps) => setNeedSetup(Array.isArray(ps) && !ps.some((p) => p.hasKey))).catch((e: any) => onError(e.message)); }, [setNeedSetup]);

  // 离开对话页清掉看板跳转角色：否则下次进对话还被残留 roleHack 拽回旧角色（选中乱跳之一）
  useEffect(() => { if (tab !== "chat" && roleHack) setRoleHack(""); }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps

  // ponytail: 全局快捷键——数字 1-4 切页（U3 设置中心聚合后 4=设置）、? 呼出速查卡、⌘/Ctrl+K 命令面板（输入框/弹层聚焦时不抢单键）
  const [cmdkOpen, setCmdkOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setKbdHelp(false); setCmdkOpen((v) => !v); return; } // ⌘K 输入框内也可呼出
      const el = document.activeElement;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || (el as HTMLElement).isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "?" || (e.shiftKey && e.key === "/")) { setKbdHelp((v) => !v); return; }
      if (e.key === "Escape") { setKbdHelp(false); setCmdkOpen(false); return; }
      if (e.key === "r" || e.key === "R") { refresh(); return; } // 任务4：全局手动刷新（输入框聚焦时已在上方拦住）
      const n = Number(e.key);
      if (n >= 1 && n <= Math.min(9, NAV.length)) setTabAndHash(NAV[n - 1].id); // U3：1 工作流 / 2 对话 / 3 会话 / 4 设置（原 4-0 低频页归入设置中心）
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }); // 每次渲染重挂——setTabAndHash 闭包吃最新 tab

  // 云效写闸门：轮询状态 + SSE 触发即时拉取（pi:yunxiao 事件由 Chat 的 SSE onmessage 派发）
  const [gate, setGate] = useState<{ pending: boolean; tool: string | null; subject: string | null; until: number; src?: string }>({ pending: false, tool: null, subject: null, until: 0 });
  useEffect(() => {
    const pull = () => apiSafe<{ pending: boolean; tool: string | null; subject: string | null; until: number; src?: string }>("/yunxiao/state", undefined, { silent: true }).then((g) => { if (g) setGate(g); });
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
      const [srcId, srcRole] = (ok ? gate.src || "" : "").split(":");
      const target = srcId || selected;
      const devBusy = (state.busy ?? []).includes(target);
      if (ok && target && !devBusy) api("/prompt", { id: target, role: srcRole || "developer", message: "云效写窗口已放行（10 分钟内无需再等确认），继续创建刚才被拦截的父任务与子任务，完成后回报工单号。" }).catch((e: any) => onError(e.message));
    } catch (e: any) { onError(e.message); }
  };
  const selectWs = async (name: string) => { try { await api("/workspaces/select", { name }); await refresh(); window.dispatchEvent(new Event("pi:refresh")); } catch (e: any) { onError(e.message); } };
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
  const aliasMap = useMemo(() => Object.fromEntries(Object.values(state.tickets).filter((x) => x.alias).map((x) => [x.id, x.alias!])), [state]);
  // v8-P3：AppContext 仍是唯一 useApp() 出口——内部值来自四店 + toasts，签名不变
  // A1：401 后整页换成登录卡（其余 UI 不渲染，避免带错误身份误操作）
  if (authRequired) return <LoginPage onLogin={onLoggedIn}/>;

  const ctx: AppCtx = { state, roles, project: ws.current, selected, onSelect: setSelected, busyList: state.busy ?? [], onRefresh: refresh, tickets: state.tickets, onSelectTicket: setSelected, refresh, onError };

  return <AppContext.Provider value={ctx}>
  <div className={`shell${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
    <aside>
      <div className="brand"><span className="logo">π</span><div><strong>Team Pi</strong><small>Agent Workflow</small></div><button className="sidebar-toggle" aria-label={sidebarCollapsed ? "展开菜单" : "收起菜单"} title={sidebarCollapsed ? "展开菜单" : "收起菜单"} onClick={() => setSidebarCollapsed(!sidebarCollapsed)}>{sidebarCollapsed ? "›" : "‹"}</button></div>      <nav>{NAV.map((n, i) => [(n.id === "settings" ? <div className="nav-sep" key="sep-settings" role="presentation"/> : null),
        <button key={n.id} className={tab === n.id ? "active" : ""} title={`${n.label}（快捷键 ${i + 1}）`} onClick={() => setTabAndHash(n.id)}><span className="no">{n.no}</span><span className="lb">{n.label}</span></button>])}</nav>
      <div className="side-foot"><span className="live"/> Kernel <code>:{window.location.port || 9800}</code>{agents && <span className={`agents-gauge${agents.slots.used >= agents.slots.max && agents.slots.max > 0 ? " hot" : ""}`} title={`v7-O4 并发 ${agents.slots.used}/${agents.slots.max}${agents.waiters ? ` · 排队 ${agents.waiters}` : ""}`}>A {agents.slots.used}/{agents.slots.max}{agents.waiters ? ` · Q${agents.waiters}` : ""}</span>}</div>
    </aside>
    <main className={(tab === "chat" || tab === "convs") ? "chat-mode" : undefined}>
      <header>
        <div><h1>{NAV.find((n) => n.id === tab)?.label}</h1><p>{tab === "settings" ? (() => { const s = SETTINGS_SECTIONS.find((x) => x.id === settingsSec); return s ? `${s.label} · ${s.desc}` : ""; })() : NAV.find((n) => n.id === tab)?.desc}</p></div>
        <div className="header-right">
          {operator ? <span className="op-chip" title={`已登录：${operator}（操作留痕入审计日志）`}><span className="op-dot" aria-hidden="true"/>{operator}</span>
            : <span className="op-chip anon" title="单人模式：TEAM_PI_AUTH=off 或未配置 operators.json（建好即自动开启鉴权）">单人模式</span>}
          <button className="ws-add" aria-label="审计日志" title="审计日志：谁在何时对什么做了什么（尾读 200 条，新→旧）" onClick={() => setAuditOpen(true)}>⧉</button>
          <button className="ws-add" aria-label="能力矩阵" title="能力矩阵：三方能力 × 读写边界 × 授权角色 × 护栏（G-T1 只读审计视角）" onClick={() => setCapsOpen(true)}>⚗</button>
          <button className="ws-add" aria-label={theme === "dark" ? "切换到亮色主题" : "切换到暗色主题"} title={theme === "dark" ? "切换到亮色主题" : "切换到暗色主题"} onClick={() => setThemeState(toggleTheme())}>{theme === "dark" ? "☀" : "☾"}</button>
          <button className="ws-add" aria-label="全局刷新" title="全局刷新（快捷键 R，输入框内不触发）" onClick={() => refresh()}>⟳</button>
          <label className="ws-picker">
            <span className="ws-icon"><Ico name="wt" size={14}/></span>
            <select aria-label="工作区" value={ws.current} onChange={(e) => selectWs(e.target.value)}>
              {ws.list.map((w) => <option key={w.name} value={w.name}>{w.kind === "project" ? "项目" : "智能体"} · {w.name}</option>)}
            </select>
            <button className="ws-add" title="新建项目（可选本机目录）" onClick={() => setProjModal(true)}>+</button>
            <button className="ws-add ws-del" title="删除当前项目（确认框，path 模式源目录不动）" onClick={deleteWs}>×</button>
          </label>
        </div>
      </header>
      {sseDown && <div className="sse-banner" role="status">⚠ 连接中断，正在重连 kernel…（期间界面不更新，操作会报错）</div>}
      {(gate.pending || gate.until > Date.now()) && <div className={`gate-bar${gate.pending ? "" : " open"}`} role="status">
        <span className={`gate-dot${gate.pending ? "" : " ok"}`} aria-hidden="true"/>
        <strong>{gate.pending ? "云效写入待确认" : "云效写窗口开放中"}</strong>
        <span className="gate-bar-tool">{gate.tool === "create_work_item" ? "创建工单" : gate.tool === "update_work_item" ? "更新工单" : gate.tool ? "工单评论" : ""}{gate.subject ? ` · ${gate.subject}` : ""}</span>
        {gate.pending
          ? <span className="gate-bar-actions"><button onClick={() => gateDecide(false)}>丢弃</button><button className="primary" onClick={() => gateDecide(true)}>确认放行（10 分钟写窗口）</button></span>
          : <span className="gate-bar-count">剩 {Math.max(1, Math.ceil((gate.until - Date.now()) / 60000))} 分钟</span>}
        {gate.src && <button className="ws-add gate-go" title="跳到来源对话" onClick={() => { const id = gate.src!.split(":")[0]; if (id && state.tickets[id]) setSelected(id); setTabAndHash("chat"); }}>去处理</button>}
      </div>}
      {needSetup && !(tab === "settings" && settingsSec === "providers") && <div className="setup-banner" role="button" onClick={() => goToSettings("providers")}>首次使用：还没有配置任何 AI 供应商密钥，点此前往「设置 · 供应商」页添加（模型 Key + Base URL）</div>}
      {tab === "board" && <Board onChat={(id, chatRole) => { setSelected(id); setRoleHack(chatRole ?? ""); setTabAndHash("chat"); }}/>}
      {tab === "chat" && <Chat ticket={ticket} aliasMap={aliasMap} initialRole={roleHack}/>}
      {tab === "convs" && <ConvsPage onError={onError}/>}
      {tab === "settings" && <SettingsCenter section={settingsSec} onSection={goToSettings} roles={roles} onError={onError} onRefreshRoles={() => refresh()} />}
      {projModal && <ProjectModal onClose={() => setProjModal(false)} onError={onError} refresh={refresh}/>}
      {auditOpen && <AuditModal onClose={() => setAuditOpen(false)} onError={onError}/>}
      {capsOpen && <CapabilityMatrixModal onClose={() => setCapsOpen(false)} onError={onError}/>}
      <Toasts toasts={toasts} dismiss={dismiss} toggle={toggle}/>
      <CmdK open={cmdkOpen} onClose={() => setCmdkOpen(false)} deps={{
        tickets: state.tickets, project: ws.current,
        onGoTab: (t) => setTabAndHash(t),
        onGoSettings: (s) => goToSettings(s),
        onNewTicket: () => { setTabAndHash("board"); window.dispatchEvent(new Event("pi:focus-create")); },
        onOpenTicket: (id) => { if (state.tickets[id]) setSelected(id); setTabAndHash("chat"); },
      }}/>
      {kbdHelp && <div className="kbd-help" role="button" tabIndex={-1} onClick={() => setKbdHelp(false)}>
        <div className="kbd-help-card" onClick={(e) => e.stopPropagation()}>
          <h3>键盘快捷键</h3>
          <table><tbody>
            {NAV.map((n, i) => <tr key={n.id}><td><kbd>{i + 1}</kbd></td><td>{n.label}{n.id === "settings" ? "（8 个分区从设置页左栏进入）" : ""}</td></tr>)}
            <tr><td><kbd>⌘/Ctrl K</kbd></td><td>命令面板：切页 / 建票 / 跳工单</td></tr>
            <tr><td><kbd>↑ ↓</kbd></td><td>工单列表移动选中行（高亮）／命令面板选项移动</td></tr>
            <tr><td><kbd>Enter</kbd></td><td>进入选中工单的对话（工单列表）／执行面板选中项</td></tr>
            <tr><td><kbd>?</kbd></td><td>呼出/关闭本速查卡</td></tr>
            <tr><td><kbd>R</kbd></td><td>全局刷新</td></tr>
            <tr><td><kbd>Esc</kbd></td><td>关闭弹层／命令面板</td></tr>
            <tr><td><kbd>双击会话名</kbd></td><td>重命名会话</td></tr>
            <tr><td><kbd>Enter</kbd></td><td>发送消息（对话输入框）</td></tr>
            <tr><td><kbd>Shift+Enter</kbd></td><td>输入框换行</td></tr>
          </tbody></table>
          <p className="kbd-hint">输入框内不生效（⌘K 除外） · 点任意处关闭</p>
        </div>
      </div>}
    </main>
  </div>
  </AppContext.Provider>;
}
