import { useEffect, useMemo, useRef, useState } from "react";
import { api, base } from "./api";
import { groupTickets, prevStage, sprintsOf, stageAction, STAGES, type Stage, type Ticket } from "./model";
import "./style.css";
import "./provider-form.css";

// 模型偶尔把系统注入的记忆块原样复述——渲染前剥离
const stripMemoryBlock = (s: string) => s.replace(/<memory-context>[\s\S]*?<\/memory-context>/g, "").trim();

const home = ""; // ponytail: 浏览器拿不到 homedir，初始目录由 kernel /projects/scan 决定（不传 root 参数）

const STAGE_NAME: Record<Stage, string> = { picked: "需求分析", confirmed: "已确认", developing: "开发中", done: "审查通过", cased: "已生成 Case", deployed: "已部署" };

type Tab = "board" | "chat" | "schedule" | "mcp" | "providers" | "skills";
type State = { tickets: Record<string, Ticket>; busy?: string[] };
type Role = { displayName: string; tools: string[]; cwd: string; readOnly: boolean; model: string };
type Task = { name: string; cron: string; role: string; prompt: string; enabled: boolean; lastRun?: { at: string; reply: string; ok: boolean } };
type Mcp = { name: string; path: string; enabled: boolean; env?: string; envReady: boolean };
type Provider = { name: string; hasKey: boolean; baseUrl?: string; api: "openai-completions" | "openai-responses" | "anthropic-messages"; models: { id: string; name: string; reasoning: boolean; contextWindow?: number; maxTokens?: number }[] };
type ModelGroup = { provider: string; models: { id: string; name: string; reasoning: boolean; levels: string[]; contextWindow?: number; maxTokens?: number }[] };
type Workspace = { current: string; list: { name: string; kind: "project" | "agent" }[] };
type Conv = { id: string; role: string; seq: number; title?: string; count: number; updatedAt: string; preview: string };

// 深色确认弹层（替代浏览器原生 confirm——白底蓝钮和整站风格不在一个次元）
function uiConfirm(message: string, opts?: { danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `<div class="modal confirm-modal"><div class="confirm-msg">${message}</div>
      <div class="confirm-btns"><button class="confirm-cancel">取消</button><button class="confirm-ok ${opts?.danger ? "danger" : ""}">${opts?.danger ? "移除" : "确定"}</button></div></div>`;
    const done = (v: boolean) => { overlay.remove(); resolve(v); };
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(false); });
    overlay.querySelector(".confirm-cancel")!.addEventListener("click", () => done(false));
    overlay.querySelector(".confirm-ok")!.addEventListener("click", () => done(true));
    document.body.appendChild(overlay);
    (overlay.querySelector(".confirm-ok") as HTMLButtonElement).focus();
  });
}

// 深色输入弹层（替代浏览器原生 prompt）
function uiPrompt(message: string, defaultValue = ""): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `<div class="modal confirm-modal"><div class="confirm-msg">${message}</div>
      <input class="confirm-input" value="${defaultValue.replace(/"/g, "&quot;")}"/>
      <div class="confirm-btns"><button class="confirm-cancel">取消</button><button class="confirm-ok">确定</button></div></div>`;
    const done = (v: string | null) => { overlay.remove(); resolve(v); };
    const input = overlay.querySelector(".confirm-input") as HTMLInputElement;
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(null); });
    overlay.querySelector(".confirm-cancel")!.addEventListener("click", () => done(null));
    overlay.querySelector(".confirm-ok")!.addEventListener("click", () => done(input.value));
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") done(input.value); if (e.key === "Escape") done(null); });
    document.body.appendChild(overlay);
    input.focus(); input.select();
  });
}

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

// tab 与 URL hash 双向同步：刷新/前进后退/分享链接都停在当前菜单（#/chat 等）
const TAB_IDS = NAV.map((n) => n.id);
const tabFromHash = (): Tab => {
  const h = location.hash.replace(/^#\/?/, "") as Tab;
  return TAB_IDS.includes(h) ? h : "board";
};

export default function App() {
  const [tab, setTabState] = useState<Tab>(tabFromHash);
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
  const [error, setError] = useState("");
  const refresh = (reset = false) => Promise.all([api<State>("/state"), api<Record<string, Role>>("/roles"), api<Workspace>("/workspaces")]).then(([s, r, w]) => {
    setState(s); setRoles(r); setWs(w);
    // 记住用户上次操作的工单（localStorage），刷新后恢复；仅在无记录/reset 时取第一个
    const last = localStorage.getItem("pi:lastTicket") ?? "";
    const candidates = Object.keys(s.tickets).filter((k) => !k.startsWith("sched:") && (s.tickets[k].project ?? "hlk-be-parent") === w.current);
    if (reset || (!selected && !(last && s.tickets[last]))) setSelected(candidates[0] ?? "");
    else if (last && s.tickets[last] && candidates.includes(last)) setSelected(last);
  }).catch((e) => setError(e.message));
  useEffect(() => { if (selected) localStorage.setItem("pi:lastTicket", selected); }, [selected]);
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
      {tab === "chat" && <Chat ticket={ticket} roles={roles} aliasMap={aliasMap} busyList={state.busy ?? []} onSelectTicket={setSelected} onRefresh={refresh} onError={setError}/>}
      {tab === "schedule" && <Schedule roles={roles} onError={setError}/>}
      {tab === "mcp" && <McpPanel onError={setError}/>}
      {tab === "providers" && <Providers onError={setError}/>}
      {tab === "skills" && <SkillsPanel onError={setError}/>}
    </main>
  </div>;
}

function Board({ project, state, selected, onSelect, onRefresh, onChat, onError }: { project: string; state: State; selected: string; onSelect: (id: string) => void; onRefresh: () => Promise<unknown>; onChat: (id: string) => void; onError: (e: string) => void }) {
  const [sprintFilter, setSprintFilter] = useState("");
  const visible = useMemo(() => Object.fromEntries(Object.entries(state.tickets).filter(([, t]) => (t.project ?? project) === project && (!sprintFilter || (t.sprint ?? "") === sprintFilter))), [state, project, sprintFilter]);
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
  const advance = async (t: Ticket) => {
    const a = stageAction(t.stage); if (!a) return;
    // 人工闸门：显式确认，写清去向（confirm:true 只是参数，这里才是"人拍板"）
    const effects: Partial<Record<Stage, string>> = {
      confirmed: "工单进入开发队列；对话中的分析会自动存为 picked 产物；将自动创建新对话（云效建子任务 + 开发）",
      deployed: "清除 worktree 提示会出现；云效状态同步待接入",
    };
    if (a.confirm && !(await uiConfirm(`人工闸门：确认将 ${t.id} 推进到「${STAGE_NAME[a.to]}」阶段？\n${effects[a.to] ? "下游：" + effects[a.to] : ""}`, { danger: a.to === "deployed" }))) return;
    try {
      await api("/advance", { id: t.id, to: a.to, confirm: a.confirm });
      // 确认需求后：自动新建 developer 对话并注入任务（云效父/子任务 + 按设计开发），用户只需在该对话里下指令
      if (a.to === "confirmed") {
        onChat(t.id); // 切到对话页
        await api("/conversations/new", { id: t.id, role: "developer" });
        await api("/prompt", { id: t.id, role: "developer", message: `两步任务：\n1) 在云效为本需求创建父任务（开发任务类型），再在其下创建后端子任务（拆分自 docs/ 设计文档）。写入需走 /yunxiao/confirm 闸门，起草后停下来等我确认。\n2) 等云效任务建完后再开始编码：find docs/ 定位设计文档（文件名含 ${t.id}），read 理解后按设计实现。先回复第 1 步的草稿清单。` });
      }
      await onRefresh();
    } catch (e: any) { onError(e.message); }
  };
  // busy 轮询：阶段执行（reviewer 编译等）持续数分钟，按钮灰 + ⟳ 是唯一"还活着"信号
  useEffect(() => { const iv = setInterval(() => { api<State>("/state").then((s) => setStateHack({ busy: s.busy ?? [] })).catch(() => {}); }, 5000); return () => clearInterval(iv); }, []);
  const [stateHack, setStateHack] = useState<{ busy: string[] }>({ busy: [] });
  const busy = stateHack.busy;
  const [artifacts, setArtifacts] = useState<{ stage: string; verdict?: string; at: string; ref: string; reply?: string }[] | null>(null);
  const showArtifacts = (t: Ticket) => api<Record<string, { at: string; verdict?: string; ref: string; reply?: string }>>(`/artifacts?id=${encodeURIComponent(t.id)}`)
    .then((d) => setArtifacts(Object.entries(d).map(([stage, v]) => ({ stage, ...v }))))
    .catch((e: any) => onError(e.message));
  const isSharedRepo = (t: Ticket) => !!t.worktree && !t.worktree.includes("/worktrees/") && /\/projects\/[^/]+\/repo$/.test(t.worktree.replace(/\/+$/, ""));
  const removeTicket = async (t: Ticket) => {
    if (!(await uiConfirm(`移除工单 ${t.id}？历史与产物保留在磁盘。`, { danger: true }))) return;
    try { await fetch(base + "/tickets", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: t.id }) }).then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error ?? "移除失败"); }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  const setAlias = async (t: Ticket) => {
    const v = await uiPrompt(`设置 ${t.id} 的别名`, t.alias ?? "");
    if (v === null) return;
    try { await api("/meta", { id: t.id, alias: v.trim() }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  const setSprint = async (t: Ticket) => {
    const v = await uiPrompt(`归入迭代（现有：${sprints.filter(Boolean).join("、") || "无"}；留空 = 未分组）`, t.sprint ?? "");
    if (v === null) return;
    try { await api("/meta", { id: t.id, sprint: v.trim() }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  return <section className="page board-page">
    <div className="create-bar"><select aria-label="迭代筛选" value={sprintFilter} onChange={(e) => setSprintFilter(e.target.value)} className="think-select"><option value="">全部迭代</option>{sprints.map((s) => <option key={s} value={s}>{s || "未分组"}</option>)}</select><input aria-label="工单编号" value={id} onChange={(e) => setId(e.target.value)} placeholder="HLKCRM-0000"/><button className="ws-add" title="浏览本机目录选 worktree" onClick={picker}>⌗</button><input aria-label="worktree路径（留空用项目 repo）" value={worktree} onChange={(e) => setWorktree(e.target.value)} placeholder="留空 = 当前项目 repo"/><button className="primary" disabled={!id} onClick={create}>+ 新建工单</button></div>
    <div className="board">{STAGES.map((stage) => <div className="column" key={stage}>
      <div className="column-head"><span className={`dot ${stage}`}/><strong>{STAGE_NAME[stage]}</strong><em>{groups[stage].length}</em></div>
      {groups[stage].map((t) => { const action = stageAction(t.stage); const isBusy = busy.includes(t.id); const ticketArts = Object.fromEntries(Object.entries(t.artifacts ?? {}).map(([k, v]: [string, any]) => [k, v])); return <article className={selected === t.id ? "ticket selected" : "ticket"} key={t.id} onClick={() => onSelect(t.id)} onContextMenu={async (e) => { e.preventDefault(); const w = await uiPrompt("设置工作区（worktree 路径）", t.worktree ?? ""); if (w?.trim()) api("/pin", { id: t.id, worktree: w.trim(), project: t.project ?? project }).then(onRefresh).catch((err) => onError(err.message)); }}>
        <div className="ticket-top"><code role="button" title="点击设置别名（对话/搜索用）" style={{cursor:"pointer"}} onClick={(e) => { e.stopPropagation(); setAlias(t); }}>{t.alias ?? t.id}</code><span role="button" title="点击归入迭代" style={{ cursor: "pointer" }} onClick={(e) => { e.stopPropagation(); setSprint(t); }}>{isBusy ? "⟳ 执行中" : t.sprint ? `🏃 ${t.sprint}` : t.project ?? "hlk"}</span></div>
        <p>{t.worktree ? (t.worktree.split("/").pop() === (t.alias ?? t.id) ? "✓ worktree 就绪" : t.worktree.split("/").pop()) : "未钉 worktree"}{t.worktree && !isSharedRepo(t) && t.worktree.split("/").pop() !== (t.alias ?? t.id) ? <em className="branch-tag" title={t.worktree}>⎇ {t.worktree.split("/").pop()}</em> : ""}</p>
        {isSharedRepo(t) && !isBusy && <button className="shared-warn" title="与其他工单共享 repo，点击创建独立 worktree 并行开发" onClick={(e) => { e.stopPropagation(); createWorktree(t); }}>⚠ 共享工作区 · 点击隔离</button>}
        <small title={t.worktree}>{new Date(t.updatedAt).toLocaleString()}</small>
        {Object.keys(ticketArts).length > 0 && <div className="artifacts-row">{Object.entries(ticketArts).map(([st, v]: [string, any]) => <button key={st} className={`verdict-badge ${v.verdict === "PASS" ? "pass" : v.verdict === "FAIL" ? "fail" : "doc"}`} title={`${STAGE_NAME[st as Stage] ?? st} 产物，点击查看`} onClick={(e) => { e.stopPropagation(); showArtifacts(t); }}>{v.verdict ?? "📄"} {STAGE_NAME[st as Stage] ?? st}</button>)}</div>}
        <div className="ticket-actions"><button onClick={(e) => { e.stopPropagation(); onChat(t.id); }}>对话</button>{action && <button className="accent" disabled={isBusy} title={isBusy ? "阶段执行中…" : action.confirm ? `人工闸门 → ${STAGE_NAME[action.to]}` : undefined} onClick={(e) => { e.stopPropagation(); advance(t); }}>{isBusy ? "⟳" : action.label}{!isBusy && action.confirm ? " ⏎" : ""}</button>}{t.stage === "developing" && <button className="ws-add" title="▶ 一键开发：developer 按设计要点在 worktree 实现" onClick={(e) => { e.stopPropagation(); onChat(t.id); api("/prompt", { id: t.id, role: "developer", message: `先 find docs/ 定位设计文档（文件名含 ${t.id}），read 理解后按设计实现。不要重新分析需求，不要读 claude-README.md（无关）。完成后跑测试并汇报改动清单。` }).then(() => onRefresh()).catch((err) => onError(err.message)); }}>▶</button>}<button className="ws-add" title={`回退到 ${STAGE_NAME[prevStage(t.stage)!]}`} onClick={(e) => { e.stopPropagation(); goBack(t); }}>←</button><button className="ws-add" title="改 worktree（目录浏览器）" onClick={(e) => { e.stopPropagation(); pickerFor(t); }}>⌗</button>{t.stage === "deployed" && t.worktree && <button className="ws-add" title="清理 worktree（MR 合并后）" onClick={(e) => { e.stopPropagation(); cleanupWorktree(t); }}>🧹</button>}<button className="ws-add" title="移除工单（历史与产物保留在磁盘）" onClick={(e) => { e.stopPropagation(); removeTicket(t); }}>×</button></div>
      </article>; })}
      {!groups[stage].length && <div className="empty">暂无工单</div>}
    </div>)}</div>
    {artifacts && <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setArtifacts(null); }}>
      <div className="modal artifacts-modal"><div className="modal-head"><strong>阶段产物</strong><button className="modal-x" onClick={() => setArtifacts(null)}>×</button></div>
        {artifacts.map((a) => <details key={a.stage} open><summary>{a.verdict ? <span className={`verdict-badge ${a.verdict === "PASS" ? "pass" : "fail"}`}>{a.verdict}</span> : "📄"} {STAGE_NAME[a.stage as Stage] ?? a.stage} <em>{new Date(a.at).toLocaleString()}</em></summary><pre>{a.reply || "（全文见 " + a.ref + "）"}</pre></details>)}
      </div>
    </div>}
  </section>;
}

function Chat({ ticket, roles, aliasMap, busyList = [], onSelectTicket, onRefresh, onError }: { ticket?: Ticket; roles: Record<string, Role>; aliasMap: Record<string, string>; busyList: string[]; onSelectTicket: (id: string) => void; onRefresh: () => Promise<void>; onError: (e: string) => void }) {
  const [role, setRole] = useState("analyst"); const [message, setMessage] = useState(""); const [busy, setBusy] = useState(false);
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
  const [curSeq, setCurSeq] = useState(0);
  const [query, setQuery] = useState("");
  const activeKey = useRef("");
  const refreshConvs = () => api<Conv[]>("/conversations").then(setConvs).catch(() => {});
  useEffect(() => { refreshConvs(); }, []);
  useEffect(() => { if (atBottom && history.length) scrollToBottom(false); }, [history.length]);
  // busy 时轮询 /history：内核后台生成，客户端通过轮询获取 streaming 文本和已完成回复
  useEffect(() => {
    if (!ticket?.id) return;
    const pull = () => api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string; model?: string } }>(`/history?id=${encodeURIComponent(ticket.id)}&role=${role}`).then((d) => {
      setHistory(d.msgs ?? []);
      // 同步 busy：别处（看板 ▶/闸门）触发的生成，聊天页轮询也能亮起"正在思考"
      if (d.streaming) { setBusy(true); setThinkBuf(d.streaming.text); if (d.streaming.model) setActiveModel(d.streaming.model); }
      else setBusy(false);
    }).catch(() => {});
    const iv = setInterval(pull, 5000);
    return () => clearInterval(iv);
  }, [ticket?.id, role]);
  useEffect(() => { activeKey.current = ticket ? `${ticket.id}:${role}` : ""; }, [ticket?.id, role]);
  useEffect(() => { if (ticket?.id) loadDraft(`${ticket.id}:${role}:auto`); }, [ticket?.id, role]);
  useEffect(() => {
    setHistory([]); setCurSeq(0); if (!ticket?.id) return;
    // 防串台：快速切换会话时，过期响应（旧会话的 /history）不得覆盖新会话的消息
    const reqKey = `${ticket.id}:${role}`;
    let cancelled = false;
    // 刷新后不丢生成中的内容：/history 附带 streaming 状态与已生成文本
    api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string; model?: string }; busy?: boolean }>(`/history?id=${encodeURIComponent(ticket.id)}&role=${role}`).then((d) => {
      if (cancelled) return;
      setHistory(d.msgs ?? []);
      if (d.streaming) { setBusy(true); setThinkBuf(d.streaming.text); if (d.streaming.model) setActiveModel(d.streaming.model); }
      else setBusy(false);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [ticket?.id, role]);
  const openConv = (() => { let seqStamp = 0; return async (c: Conv) => { const my = ++seqStamp; saveDraft(); loadDraft(`${c.id}:${c.role}:${c.seq}`); try { await api("/conversations/select", { id: c.id, role: c.role, seq: c.seq }); localStorage.setItem(`pi:seen:${c.id}:${c.role}:${c.seq}`, c.updatedAt); onSelectTicket(c.id); setRole(c.role); const h = await api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string } }>(`/history?id=${encodeURIComponent(c.id)}&role=${c.role}&seq=${c.seq}`); if (my !== seqStamp) return; setHistory(h.msgs ?? []); setCurSeq(c.seq);
          if (h.streaming) { setBusy(true); setThinkBuf(h.streaming.text); } } catch (e: any) { onError(e.message); } };}) ();
  // 刷新后若当前会话 0 条且存在有内容的线 → 自动切到有数据的最新线（防"内容丢失"错觉）
  useEffect(() => {
    if (!ticket || busy) return;
    const mine = convs.filter((c) => c.id === ticket.id && c.role === role);
    if (!mine.length) return;
    const cur = mine.find((c) => c.seq === curSeq);
    // curSeq=0（刷新后未选线）或当前线 0 条且有内容的线存在 → 自动落到有数据的最新线
    if ((curSeq === 0 || (cur && cur.count === 0)) && mine.some((c) => c.count > 0)) {
      const best = mine.filter((c) => c.count > 0).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      openConv(best);
    }
  }, [convs, ticket?.id, role]);
  const deleteConv = async (c: Conv) => { if (!(await uiConfirm(`删除会话 ${c.id}${c.seq > 1 ? ` #${c.seq}` : ""}？（移入回收站，可在会话面板底部「回收站」恢复）`, { danger: true }))) return; try { const r = await fetch(base + "/conversations", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: c.id, role: c.role, seq: c.seq }) }); const d = await r.json(); if (!r.ok && r.status !== 404) throw new Error(d.error ?? "删除失败"); if (ticket?.id === c.id && role === c.role && curSeq === c.seq) { setHistory([]); setCurSeq(0); } await refreshConvs(); await refreshTrash(); } catch (e: any) { onError(e.message); } };
  const [trash, setTrash] = useState<{ file: string; id: string; role: string; seq: number }[]>([]);
  const refreshTrash = () => api<{ file: string; id: string; role: string; seq: number }[]>("/trash").then(setTrash).catch(() => {});
  useEffect(() => { refreshTrash(); }, []);
  const restoreConv = async (f: string) => { try { const r = await api<{ id: string; role: string; seq: number }>("/trash/restore", { file: f }); await refreshConvs(); await refreshTrash(); await openConv({ id: r.id, role: r.role, seq: r.seq, count: 0, updatedAt: "", preview: "" }); } catch (e: any) { onError(e.message); } };
  const newConversation = async () => {
    let tid = ticket?.id ?? "";
    if (!tid) {
      const v = await uiPrompt("新对话关联的工单号（留空 = 不关联）", "");
      if (v === null) return;
      tid = v.trim();
      if (tid) { try { await api("/pin", { id: tid }); await onRefresh(); } catch (e: any) { return onError(e.message); } }
    }
    try { const r = await api<{ seq: number }>("/conversations/new", { id: tid, role }); setHistory([]); setCurSeq(r.seq); refreshConvs(); onSelectTicket(tid); } catch (e: any) { onError(e.message); }
  };
  const renameConversation = async (c: Conv) => { const title = await uiPrompt("会话标题", c.title ?? `${c.id}${c.seq > 1 ? ` #${c.seq}` : ""}`); if (!title?.trim()) return; try { await api("/conversations/rename", { id: c.id, role: c.role, seq: c.seq, title }); refreshConvs(); } catch (e: any) { onError(e.message); } };
  const stop = async () => { if (!ticket) return; try { await api("/stop", { id: ticket.id, role }); setBusy(false); } catch (e: any) { onError(e.message); } };
  const shownConvs = convs.filter((c) => `${c.title ?? ""} ${c.id} ${c.role} ${c.preview}`.toLowerCase().includes(query.trim().toLowerCase()));
  // 按工单分组（组标题=alias/id + 阶段），组内按时间排序；工单名取 alias 或 id
  const convGroups = useMemo(() => {
    const g = new Map<string, { label: string; stage?: string; items: Conv[] }>();
    for (const c of shownConvs) {
      const label = aliasMap[c.id] ?? c.id;
      if (!g.has(c.id)) g.set(c.id, { label, items: [] });
      g.get(c.id)!.items.push(c);
    }
    return [...g.entries()].map(([id, v]) => ({ id, label: v.label, items: v.items })).sort((a, b) => {
      const la = Math.max(...a.items.map((x) => x.updatedAt.localeCompare("")));
      const lb = Math.max(...b.items.map((x) => x.updatedAt.localeCompare("")));
      return lb - la;
    });
  }, [shownConvs, aliasMap]);
  const [liveTool, setLiveTool] = useState("");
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
  useEffect(() => {
    if (!ticket?.id) { setStageArts([]); return; }
    api<Record<string, { verdict?: string; reply?: string; at: string }>>(`/artifacts?id=${encodeURIComponent(ticket.id)}`).then((d) => {
      setStageArts(Object.entries(d).filter(([, a]) => a.reply).map(([stage, a]) => ({ stage, verdict: a.verdict, reply: a.reply, at: a.at })).sort((a, b) => b.at.localeCompare(a.at)));
    }).catch(() => setStageArts([]));
  }, [ticket?.id, ticket?.stage]);
  useEffect(() => {
    if (!ticket || !busy) { setQueue([]); return; }
    const pull = () => api<{ id: string; text: string }[]>(`/queue?id=${encodeURIComponent(ticket.id)}&role=${role}`).then(setQueue).catch(() => {});
    pull();
    const iv = setInterval(pull, 3000);
    return () => clearInterval(iv);
  }, [ticket?.id, role, busy]);
  const [ctxUsage, setCtxUsage] = useState<{ tokens: number | null; contextWindow: number; percent: number | null } | null>(null);
  useEffect(() => {
    if (!ticket) return;
    const pull = () => api<{ tokens: number | null; contextWindow: number; percent: number | null }>(`/context?id=${encodeURIComponent(ticket.id)}&role=${role}`).then(setCtxUsage).catch(() => {});
    pull();
    const iv = setInterval(pull, 4000);
    return () => clearInterval(iv);
  }, [ticket?.id, role]);
  useEffect(() => {
    const es = new EventSource(base + "/events");
    es.onmessage = (ev) => { try { const d = JSON.parse(ev.data); if (d.key && d.key !== activeKey.current) return; if (["model", "tool", "thinking", "delta", "retry"].includes(d.type)) setBusy(true); if (d.type === "model") setActiveModel(`${d.provider}/${d.model}${d.thinking ? ` · ${d.thinking}` : ""}`); if (d.type === "tool") setLiveTool(`${d.name} ${String(JSON.stringify(d.args ?? {})).slice(0, 90)}`); if (d.type === "thinking") { setThinkBuf((b) => (b + d.text).slice(-600)); setLiveText(""); } if (d.type === "delta") { deltaBuf.current += d.text; setLiveText(deltaBuf.current.slice(-2000)); } if (d.type === "retry") { setLiveTool(`重试 ${d.attempt}/${d.maxAttempts} · ${Math.round((d.delayMs ?? 0) / 1000)}s · ${String(d.message).slice(0, 60)}`); } if (d.type === "error") onError(d.message); if (d.type === "done") { setBusy(false); setLiveTool(""); setThinkBuf(""); setLiveText(""); deltaBuf.current = ""; const [hid, hrole] = activeKey.current.split(":"); api<{ msgs: { who: string; text: string }[] }>(`/history?id=${encodeURIComponent(hid)}&role=${hrole}`).then((r) => setHistory(r.msgs ?? [])).catch(() => {}); } } catch {} };
    return () => es.close();
  }, []);
  useEffect(() => {
    const pull = () => api<ModelGroup[]>("/models").then(setGroups).catch(() => {});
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
    }).catch(() => {});
  }, [groups, role, roles]);
  const curModel = groups.flatMap((g) => g.models.map((m) => ({ ...m, provider: g.provider }))).find((m) => `${m.provider}/${m.id}` === modelRef);
  const send = async () => {
    if (!ticket || (!message.trim() && !imgPreview)) return;
    const q = message; let queued = false;
    setMessage(""); setImgPreview(""); if (draftKey.current) localStorage.removeItem(`pi:draft:${draftKey.current}`); setBusy(true);
    // 乐观显示用户消息；queued 时 kernel 不写 history → 等 drain 发送后 5s 轮询 /history 自动出现
    setHistory((h) => [...h, { who: "你", text: q, image: imgPreview || undefined }]);
    try {
      const r = await api<{ reply: string; queued?: boolean }>("/prompt", { id: ticket.id, role, message: q, thinking, model: modelRef || undefined, image: imgPreview || undefined });
      queued = Boolean(r.queued);
    } catch (e: any) { onError(e.message); setBusy(false); }
    finally {
      // async 模式：busy 保持 true（打点动画即"思考中"），由 SSE done 或轮询 streaming 结束清除
      refreshConvs();
    }
  };
  const cfg = roles[role];
  const renameWorktree = async () => { if (!ticket) return; const w = await uiPrompt("设置工作区（worktree 路径）", ticket.worktree ?? ""); if (w === null || !w.trim()) return; try { await api("/pin", { id: ticket.id, worktree: w.trim(), project: ticket.project }); await onRefresh(); } catch (e: any) { onError(e.message); } };
  return <section className="page chat-layout"><aside className="conv-panel"><div className="conv-head"><button className="primary" onClick={newConversation} disabled={false}>+ 新对话</button><input aria-label="搜索会话" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索会话…"/></div><div className="conv-list">{convGroups.map((grp) => <details className="conv-group" key={grp.id} open>
      <summary className="conv-group-head"><strong>{grp.label}</strong><em>{grp.items.length}</em></summary>
      <div className="conv-group-items">{grp.items.map((c) => <div className="conv-row" key={`${c.id}:${c.role}:${c.seq}`}><button className={ticket?.id === c.id && role === c.role && curSeq === c.seq ? "conv-item active" : "conv-item"} onClick={() => openConv(c)} onDoubleClick={(e) => { e.stopPropagation(); renameConversation(c); }} title="双击重命名"><strong>{c.title ?? `${aliasMap[c.id] ?? c.id}${c.seq > 1 ? ` #${c.seq}` : ""}`}</strong><em>{c.role} · {c.count} 条</em>{(() => { const k = `pi:seen:${c.id}:${c.role}:${c.seq}`; const seen = localStorage.getItem(k); return (!seen || c.updatedAt > seen) && c.count > 0 ? <u className="new-dot" title="有新回复"/> : null; })()}<small>{c.preview || "…"}</small></button><button className="conv-delete" aria-label={`删除 ${c.id} #${c.seq}`} onClick={() => deleteConv(c)}>×</button></div>)}</div></details>)}</div>
      {trash.length > 0 && <details className="trash-panel"><summary>🗑 回收站 ({trash.length})</summary>
        {trash.map((x) => <div className="trash-row" key={x.file}><span>{x.id} · {x.role} #{x.seq}</span><button onClick={() => restoreConv(x.file)}>恢复</button></div>)}
      </details>}</aside><div className="chat-main"><div className="chat-meta"><code>{ticket ? (aliasMap[ticket.id] ?? ticket.id) : "未选择工单"}</code><span>{ticket ? STAGE_NAME[ticket.stage] : "历史会话"}</span>{activeModel && <span role="button" title="点击修改当前模型的上下文长度（写入供应商配置）" style={{cursor:"pointer"}} onClick={async () => { if (!curModel) return; const prov = activeModel.split("/")[0]; const v = await uiPrompt(`修改 ${activeModel} 上下文长度（tokens）`, String(curModel.contextWindow ?? "")); if (v === null) return; try { const pv = await api<Provider[]>("/providers"); const p = pv.find((x) => x.name === prov); if (!p) throw new Error(`内置供应商 ${prov} 的上下文由 pi 注册表定义，请在供应商页自定义`); await api("/providers", { name: prov, baseUrl: p.baseUrl, api: p.api, models: p.models.map((x) => x.id === curModel.id ? { ...x, contextWindow: Number(v) || undefined } : x) }); } catch (e: any) { onError(e.message); } }}>{activeModel}{curModel?.contextWindow ? ` · ${(curModel.contextWindow/1000)}k ctx` : ""}</span>}<small className="wt-link" onClick={renameWorktree} title="点击设置工作区">{ticket ? (ticket.worktree ?? "⚠ 未钉 worktree，点击设置") : "从左侧选择历史，或先去工作流选择工单"}</small></div><div className="messages" ref={msgsRef} onScroll={(e) => { const el = e.currentTarget; setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 60); }}>{!history.length && <div className="hero-empty"><b>从当前阶段继续</b><span>角色只能使用右侧列出的工具，cwd 已钉定。</span></div>}{stageArts.length > 0 && <div className="stage-arts">{stageArts.map((sa) => <details className="stage-art" key={sa.stage} open={sa.stage === ticket?.stage}><summary>{sa.verdict ? <span className={`verdict-badge ${sa.verdict === "PASS" ? "pass" : "fail"}`}>{sa.verdict}</span> : "📄"} {STAGE_NAME[sa.stage as Stage] ?? sa.stage} 产物 <em>{new Date(sa.at).toLocaleString()}</em></summary><pre>{(sa.reply ?? "").slice(0, 1500)}</pre></details>)}</div>}{history.map((m, i) => m.who === "system" ? <div className="sys-note" key={i}>{m.text}</div> : <div className={m.who === "你" || m.who === "user" ? "message mine" : "message"} key={i}><strong>{m.who === "user" ? "你" : m.who}</strong>{(m as any).image && <img src={(m as any).image} className="msg-img"/>}<pre>{stripMemoryBlock(m.text)}</pre></div>)}{busy && <div className="live-block">{liveText && <div className="message"><strong>assistant</strong><pre>{liveText}▍</pre></div>}{(thinkBuf || liveTool) && <details open={!!liveText} className="think-box"><summary>{liveTool ? `工具 ${liveTool.split(" ")[0]}` : "思考中…"}</summary>{thinkBuf && <pre>{thinkBuf}</pre>}</details>}{!thinkBuf && !liveTool && !liveText && <div className="typing"><i/><i/><i/></div>}</div>}</div>{queue.length > 0 && <div className="queue-card">
  <div className="queue-head"><span>⏳ 消息队列</span><em>{queue.length}</em></div>
  <div className="queue-list">{queue.map((qm, i) => <div className="queue-row" key={qm.id}>
    <i>{i + 1}</i>
    <span>{qm.text.slice(0, 40)}</span>
    <div className="queue-ops">
      <button className="steer-btn" title="立即插话（打断当前）" onClick={() => api("/prompt", { id: ticket!.id, role, message: qm.text }).then(() => setQueue((q) => q.filter((x) => x.id !== qm.id))).catch(() => {})}>⚡</button><button title="移到最前" disabled={i === 0} onClick={() => api("/queue/move", { id: ticket!.id, role, msgId: qm.id }).then(() => setQueue((q) => { const n = [...q]; const [m] = n.splice(i, 1); n.unshift(m); return n; })).catch(() => {})}>↑</button>
      <button title="移除" onClick={() => fetch(base + "/queue", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: ticket!.id, role, msgId: qm.id }) }).then(() => setQueue((q) => q.filter((x) => x.id !== qm.id))).catch(() => {})}>×</button>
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
                } catch (e: any) { onError(e.message); }
              };
              if (!cw) return <span className="ctx-usage" title="发送首条消息后显示用量；点击预设模型上下文长度" style={{ cursor: "pointer" }} onClick={edit}>ctx 待统计</span>;
              const pct = Math.min(100, (used / cw) * 100);
              const tier = pct > 80 ? " danger" : pct > 60 ? " warn" : "";
              return <span className={`ctx-usage${tier}`} title={pct > 85 ? "上下文接近上限——建议点「+ 新对话」开新时间线（上下文重置）" : "点击编辑上下文长度"} style={{ cursor: "pointer" }} onClick={edit}>{(used/1000).toFixed(1)}k / {Math.round(cw/1000)}k · 剩余 {((cw-used)/1000).toFixed(1)}k</span>;
            })()}<span className="context-bar"><i className={(() => { const pct = ctxUsage?.percent ?? 0; return pct > 80 ? "danger" : pct > 60 ? "warn" : ""; })()} style={{ width: `${Math.min(100, ctxUsage?.percent ?? 0)}%` }}/></span></div><textarea disabled={!ticket} value={message} onChange={(e) => setMessage(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} onPaste={(e) => { const items = Array.from(e.clipboardData?.items ?? []); const img = items.find((i) => i.type.startsWith("image/")); if (img) { e.preventDefault(); const f = img.getAsFile(); if (!f) return; const rd = new FileReader(); rd.onload = () => setImgPreview(String(rd.result)); rd.readAsDataURL(f); } }} placeholder="输入消息... (Enter 发送，Shift+Enter 换行，可粘贴图片)" rows={1}/>{imgPreview && <div className="img-preview"><img src={imgPreview}/><button onClick={() => setImgPreview("")}>×</button></div>}<div className="composer-tools"><select aria-label="模型" value={modelRef} onChange={(e) => { setModelRef(e.target.value); localStorage.setItem("pi:model", e.target.value); const g2 = groups.flatMap((x) => x.models.map((m) => ({ ...m, provider: x.provider }))).find((m) => `${m.provider}/${m.id}` === e.target.value); const lv = g2?.levels ?? ["high"]; setThinking(lv.includes("high") ? "high" : lv[lv.length - 1]); }} className="think-select">{groups.map((g) => <optgroup key={g.provider} label={g.provider}>{g.models.map((m) => <option key={m.id} value={`${g.provider}/${m.id}`}>{m.name}</option>)}</optgroup>)}</select><select aria-label="思考级别" value={thinking} onChange={(e) => setThinking(e.target.value)} className="think-select">{(curModel?.levels ?? ["high"]).map((x) => <option key={x} value={x}>{x === "off" ? "思考关" : x}</option>)}</select>{busy && <button className="stop-btn" onClick={stop}>停止</button>}<button className="send-btn" disabled={!ticket || (!message.trim() && !imgPreview)} onClick={send} aria-label={busy ? "插话排队" : "发送"} title={busy ? "插话：本轮完成后自动送达" : "发送（Enter）"}>{busy ? "⇥" : "↑"}</button></div></div></div></div>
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
  const del = async (t: Task) => { if (await uiConfirm(`删除任务 ${t.name}？`, { danger: true })) fetch(base + "/schedule", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: t.name }) }).then(refresh).catch((e) => onError(e.message)); };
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
  const [def, setDef] = useState<{ defaultProvider: string; defaultModel: string }>({ defaultProvider: "", defaultModel: "" });
  const refreshDef = () => api<{ defaultProvider: string; defaultModel: string }>("/settings").then((s) => setDef({ defaultProvider: s.defaultProvider, defaultModel: s.defaultModel })).catch(() => {});
  const [status, setStatus] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState(false); const [nName, setNName] = useState(""); const [nKey, setNKey] = useState(""); const [nUrl, setNUrl] = useState("");
  const [nApi, setNApi] = useState<Provider["api"]>("openai-completions"); const [nModels, setNModels] = useState<{ id: string; contextWindow?: number; maxTokens?: number }[]>([]); const [modelDraft, setModelDraft] = useState(""); const [discovering, setDiscovering] = useState(false);
  const refresh = () => api<Provider[]>("/providers").then(setItems).catch((e) => onError(e.message)); useEffect(() => { refresh(); refreshDef(); }, []);
  const save = async (name: string) => { try { await api("/providers", { name, apiKey: key }); setEditing(""); setKey(""); window.dispatchEvent(new Event("pi:refresh")); await refresh(); } catch (e: any) { onError(e.message); } };
  const test = async (name: string) => { setStatus((s) => ({ ...s, [name]: "测试中…" })); try { const r = await api<{ ok: boolean; message: string }>("/providers/test", { name }); setStatus((s) => ({ ...s, [name]: `${r.ok ? "✓" : "!"} ${r.message}` })); } catch (e: any) { setStatus((s) => ({ ...s, [name]: `! ${e.message}` })); } };
  const fetchModels = async (name: string) => { setStatus((s) => ({ ...s, [name]: "获取模型中…" })); try { const r = await api<{ count: number; endpoint: string }>("/providers/models", { name }); setStatus((s) => ({ ...s, [name]: `✓ 已获取 ${r.count} 个模型` })); await refresh(); } catch (e: any) { setStatus((s) => ({ ...s, [name]: `! ${e.message}` })); } };
  const addManualModel = () => { const id = modelDraft.trim(); if (id && !nModels.some((m) => m.id === id)) setNModels((m) => [...m, { id }]); setModelDraft(""); };
  const discover = async () => { setDiscovering(true); try { const r = await api<{ baseUrl: string; models: string[] }>("/providers/discover", { baseUrl: nUrl, apiKey: nKey, api: nApi }); setNUrl(r.baseUrl); setNModels(r.models.map((id) => ({ id }))); } catch (e: any) { onError(e.message); } finally { setDiscovering(false); } };
  const resetAdd = () => { setAdding(false); setNName(""); setNKey(""); setNUrl(""); setNApi("openai-completions"); setNModels([]); setModelDraft(""); };
  const setDefaultModel = async (provider: string, model: string) => { try { await api("/settings", { defaultProvider: provider, defaultModel: model }); await refreshDef(); } catch (e: any) { onError(e.message); } };
  const setDefaultProvider = async (provider: string) => { const first = items.find((x) => x.name === provider)?.models[0]; try { await api("/settings", { defaultProvider: provider, defaultModel: first?.id ?? "" }); await refreshDef(); } catch (e: any) { onError(e.message); } };
  const add = async () => { try { await api("/providers", { name: nName, apiKey: nKey, baseUrl: nUrl, api: nApi, models: nModels }); resetAdd(); window.dispatchEvent(new Event("pi:refresh")); refresh(); } catch (e: any) { onError(e.message); } };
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
          <div className="model-list">{nModels.map((m) => <div className="model-row" key={m.id}><code>{m.id}</code><input className="ctx-input" type="number" placeholder="上下文 128000" value={m.contextWindow ?? ""} onChange={(e) => setNModels((ms) => ms.map((x) => x.id === m.id ? { ...x, contextWindow: Number(e.target.value) || undefined } : x))}/><input className="ctx-input" type="number" placeholder="输出 16384" value={m.maxTokens ?? ""} onChange={(e) => setNModels((ms) => ms.map((x) => x.id === m.id ? { ...x, maxTokens: Number(e.target.value) || undefined } : x))}/><button aria-label={`删除 ${m.id}`} onClick={() => setNModels((ms) => ms.filter((x) => x.id !== m.id))}>×</button></div>)}{!nModels.length && <p>还没有模型。可手动添加，或从 OpenAI 兼容端点自动获取。</p>}</div>
        </div>
      </div>
      <div className="provider-form-foot"><p><span>i</span> 添加供应商前，请至少添加一个模型。</p><div><button onClick={resetAdd}>取消</button><button className="primary" onClick={add} disabled={!nName || !nUrl || !nKey || !nModels.length}>添加供应商</button></div></div>
    </div>
    : <div className="create-bar"><button className="primary" onClick={() => setAdding(true)}>+ 新增供应商</button></div>}
    <div className="provider-grid">{items.map((p) => <article className={`provider-card ${def.defaultProvider === p.name ? "is-default" : ""}`} key={p.name}>
      <div className="provider-head"><strong>{p.name}</strong><div>{def.defaultProvider === p.name && <span className="pill default-pill">当前默认</span>}<span className="pill">{p.api}</span><span className={p.hasKey ? "pill ok" : "pill warn"}>{p.hasKey ? "已配置密钥" : "未配置"}</span></div></div>
      <div className="prov-rows">
        <div className="prov-row"><span>Provider</span><code>{p.name}</code></div>
        {p.baseUrl && <div className="prov-row"><span>Base URL</span><code>{p.baseUrl}</code></div>}
        <div className="prov-row"><span>模型列表</span><span className="prov-count">{p.models.length} 个模型</span></div>
        <div className="prov-row"><span>默认模型</span><select className="default-model-select" value={def.defaultProvider === p.name ? def.defaultModel : ""} onChange={(e) => { if (e.target.value) setDefaultModel(p.name, e.target.value); }} disabled={def.defaultProvider === p.name && !!def.defaultModel ? false : false}>
          <option value="">{def.defaultProvider === p.name && def.defaultModel ? def.defaultModel : "选择模型..."}</option>
          {p.models.filter((m) => !(def.defaultProvider === p.name && def.defaultModel === m.id)).map((m) => <option key={m.id} value={m.id}>{m.id}</option>)}
        </select></div>
      </div>
      <div className="chips">{p.models.map((m) => <code key={m.id} title={`${m.id} · 上下文 ${m.contextWindow ?? "?"}${m.maxTokens ? ` · 输出 ${m.maxTokens}` : ""}（点击改上下文）`} className={`ctx-chip ${def.defaultProvider === p.name && def.defaultModel === m.id ? "is-default" : ""}`} onClick={async () => { const v = await uiPrompt(`修改 ${p.name}/${m.id} 上下文长度（tokens）`, String(m.contextWindow ?? "")); if (v === null) return; try { await api("/providers", { name: p.name, baseUrl: p.baseUrl, api: p.api, models: p.models.map((x) => x.id === m.id ? { ...x, contextWindow: Number(v) || undefined } : x) }); await refresh(); } catch (e: any) { onError(e.message); } }}>{m.name}{m.reasoning ? " ✦" : ""}{m.contextWindow ? <em>{Math.round(m.contextWindow / 1000)}k</em> : ""}{def.defaultProvider === p.name && def.defaultModel === m.id && <i className="default-tag">默认</i>}</code>)}</div>
      <p className="test-line">{status[p.name] ?? ""}</p>
      <div className="provider-links">
        {def.defaultProvider === p.name
          ? <span className="plink disabled">当前默认</span>
          : <button className="plink" onClick={() => setDefaultProvider(p.name)}>设为默认 Provider</button>}
        <button className="plink" onClick={() => test(p.name)}>连接测试</button>
        <button className="plink" onClick={() => fetchModels(p.name)}>获取模型</button>
        {editing === p.name ? <div className="key-edit"><input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="API Key"/><button className="primary" onClick={() => save(p.name)}>保存</button><button onClick={() => { setEditing(""); setKey(""); }}>取消</button></div>
          : <button className="plink" onClick={() => { setEditing(p.name); setKey(""); }}>{p.hasKey ? "更换密钥" : "配置密钥"}</button>}
      </div>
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

