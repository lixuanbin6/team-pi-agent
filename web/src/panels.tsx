import { useEffect, useMemo, useRef, useState } from "react";
import { api, base } from "./api";
import type { Mcp, Provider, Role, Task } from "./ui";
import { uiConfirm, uiPrompt, uiPick } from "./ui";

function renderMd(src: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const lines = esc(src).split("\n");
  let html = "", inCode = false, inTable = false;
  const closeTable = () => { if (inTable) { html += "</tbody></table>"; inTable = false; } };
  const inline = (s: string) => s
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  for (const line of lines) {
    if (line.startsWith("```")) { closeTable(); html += inCode ? "</code></pre>" : "<pre class=\"kb-code\"><code>"; inCode = !inCode; continue; }
    if (inCode) { html += line + "\n"; continue; }
    if (/^\|.*\|$/.test(line)) {
      const cells = line.split("|").slice(1, -1).map((c) => c.trim());
      if (/^[\s:-]+$/.test(line.replace(/\|/g, ""))) continue; // 分隔行
      if (!inTable) { html += '<table class="kb-table"><thead><tr>' + cells.map((c) => `<th>${inline(c)}</th>`).join("") + "</tr></thead><tbody>"; inTable = true; continue; }
      html += "<tr>" + cells.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>"; continue;
    }
    closeTable();
    const h = /^(#{1,4})\s+(.*)/.exec(line);
    if (h) { html += `<h${h[1].length + 1} class="kb-h">${inline(h[2])}</h${h[1].length + 1}>`; continue; }
    if (/^[-*]\s+/.test(line)) { html += `<div class="kb-li">${inline(line.replace(/^[-*]\s+/, ""))}</div>`; continue; }
    if (line.startsWith(">")) { html += `<blockquote class="kb-quote">${inline(line.replace(/^>\s?/, ""))}</blockquote>`; continue; }
    if (line.trim()) html += `<p class="kb-p">${inline(line)}</p>`;
  }
  closeTable();
  return html;
}

export function Schedule({ roles, onError }: { roles: Record<string, Role>; onError: (e: string) => void }) {
  const [tasks, setTasks] = useState<Record<string, Task>>({}); const [running, setRunning] = useState("");
  const [form, setForm] = useState<{ name: string; cron: string; role: string; prompt: string; title?: string; assignee?: string; planStart?: string; planEnd?: string; status?: string } | null>(null);
  const refresh = () => api<Record<string, Task>>("/schedule").then(setTasks).catch((e) => onError(e.message));
  useEffect(() => { refresh(); }, []);
  const toggle = (t: Task) => api("/schedule/toggle", { name: t.name, enabled: !t.enabled }).then(refresh).catch((e) => onError(e.message));
  // ponytail: 三个可直编字段走 POST /schedule 全量保存（kernel 已回填 lastRun，不丢）
  const patch = (t: Task, fields: Partial<Task>) => api("/schedule", { name: t.name, cron: t.cron, role: t.role, prompt: t.prompt, enabled: t.enabled, title: t.title, assignee: t.assignee, planStart: t.planStart, planEnd: t.planEnd, status: t.status, ...fields }).then(refresh).catch((e: any) => onError(e.message));
  const run = async (t: Task) => { setRunning(t.name); try { await api("/schedule/run", { name: t.name }); await refresh(); } catch (e: any) { onError(e.message); } finally { setRunning(""); } };
  const del = async (t: Task) => { if (await uiConfirm(`删除任务 ${t.name}？`, { danger: true })) fetch(base + "/schedule", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: t.name }) }).then(refresh).catch((e) => onError(e.message)); };
  const save = async () => { if (!form) return; try { await api("/schedule", form); setForm(null); refresh(); } catch (e: any) { onError(e.message); } };
  return <section className="page">
    {form ? <div className="sched-form"><input placeholder="任务名" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })}/><input placeholder="标题（可选）" value={form.title ?? ""} onChange={(e) => setForm({ ...form, title: e.target.value })}/><input placeholder="负责人（可选）" value={form.assignee ?? ""} onChange={(e) => setForm({ ...form, assignee: e.target.value })}/><input placeholder="cron（*/30 * * * *）" value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })}/><label className="sched-date">计划开始<input type="date" value={form.planStart ?? ""} onChange={(e) => setForm({ ...form, planStart: e.target.value })}/></label><label className="sched-date">计划完成<input type="date" value={form.planEnd ?? ""} onChange={(e) => setForm({ ...form, planEnd: e.target.value })}/></label><select value={form.status ?? ""} onChange={(e) => setForm({ ...form, status: e.target.value })}><option value="">状态（未设）</option><option value="未开始">未开始</option><option value="进行中">进行中</option><option value="已完成">已完成</option><option value="已阻塞">已阻塞</option></select><select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>{Object.entries(roles).map(([k, v]) => <option key={k} value={k}>{v.displayName}</option>)}</select><textarea placeholder="prompt" value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })}/><button className="primary" onClick={save} disabled={!form.name || !form.cron || !form.prompt}>保存</button><button onClick={() => setForm(null)}>取消</button></div>
    : <div className="create-bar"><button className="primary" onClick={() => setForm({ name: "", cron: "*/30 * * * *", role: "ops", prompt: "" })}>+ 新建任务</button></div>}
    <div className="stats"><Stat label="任务数" value={Object.keys(tasks).length}/><Stat label="启用中" value={Object.values(tasks).filter((t) => t.enabled).length}/><Stat label="上次成功" value={Object.values(tasks).filter((t) => t.lastRun?.ok).length}/></div>
{Object.keys(tasks).length > 0 && <div className="sched-table-head"><span>任务</span><span>负责人</span><span>计划开始</span><span>计划完成</span><span>状态</span><span>操作</span></div>}
<div className="list">{Object.values(tasks).map((t) => <article className="row-card" key={t.name}><button className={t.enabled ? "switch on" : "switch"} onClick={() => toggle(t)} aria-label={`${t.name} 开关`}><i/></button><div className="row-body"><div><strong>{t.name}</strong>{t.title && <span title={t.title}> · {t.title}</span>}<span className="pill">{roles[t.role]?.displayName ?? t.role}</span><code className="sched-cron">{t.cron}</code></div>
{/* ponytail: 负责人=文本 blur 存，计划起止=原生 date 选即存，状态=下拉选即存——列序与表头一致 */}
<div className="sched-meta">
  <span className="sm-cell"><input className="sched-inline" defaultValue={t.assignee ?? ""} placeholder="--" onBlur={(e) => { if (e.target.value !== (t.assignee ?? "")) patch(t, { assignee: e.target.value }); }}/></span>
  <span className="sm-cell"><input type="date" defaultValue={t.planStart ?? ""} onChange={(e) => patch(t, { planStart: e.target.value })}/></span>
  <span className="sm-cell"><input type="date" defaultValue={t.planEnd ?? ""} onChange={(e) => patch(t, { planEnd: e.target.value })}/></span>
  <span className="sm-cell"><select className={t.status === "已完成" ? "st-done" : t.status === "进行中" ? "st-doing" : t.status === "已阻塞" ? "st-block" : ""} defaultValue={t.status ?? ""} onChange={(e) => patch(t, { status: e.target.value })}><option value="">--</option><option>未开始</option><option>进行中</option><option>已完成</option><option>已阻塞</option></select></span>
  <span className="sm-cell sm-ops"><button onClick={() => run(t)} disabled={running === t.name}>{running === t.name ? "⟳" : "▶"}</button><button onClick={() => setForm({ name: t.name, cron: t.cron, role: t.role, prompt: t.prompt, title: t.title, assignee: t.assignee, planStart: t.planStart, planEnd: t.planEnd, status: t.status })}>编辑</button><button className="danger-btn" onClick={() => del(t)}>删</button></span>
</div>
<p>{t.prompt}</p>{t.lastRun && <details><summary>{t.lastRun.ok ? "✓" : "✕"} 上次运行 {new Date(t.lastRun.at).toLocaleString()}</summary><pre>{t.lastRun.reply}</pre></details>}
{!!(t as any).history?.length && <details><summary>历史 {(t as any).history.length} 条</summary>{(t as any).history.map((h: any, i: number) => <details key={i}><summary>{h.ok ? "✓" : "✕"} {new Date(h.at).toLocaleString()}</summary><pre>{h.reply}</pre></details>)}</details>}</div><div className="row-actions"><button onClick={() => run(t)} disabled={running === t.name}>{running === t.name ? "运行中" : "立即运行"}</button><button onClick={() => setForm({ name: t.name, cron: t.cron, role: t.role, prompt: t.prompt })}>编辑</button><button className="danger-btn" onClick={() => del(t)}>删除</button></div></article>)}</div></section>;
}

// 项目记忆页（mem0；设计见 docs/DESIGN-MEMORY.md）：配置卡 + 记忆库（手动添加/搜索/分类/详情/分页/删除）

export function MemoryPanel({ onError }: { onError: (e: string) => void }) {
  type MemCfgUi = { url: string; enabled: boolean; scope: string; resolvedScope: string; active: boolean };
  type MemItemUi = { id: string; memory: string; ticket?: string; attributedTo?: string; createdAt?: string };
  const [cfg, setCfg] = useState<MemCfgUi | null>(null);
  const [url, setUrl] = useState(""); const [scope, setScope] = useState("");
  const [items, setItems] = useState<MemItemUi[] | null>(null);
  const [listErr, setListErr] = useState("");
  const [draft, setDraft] = useState(""); const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState(""); const [topic, setTopic] = useState("");
  const [drawer, setDrawer] = useState(false);
  const [openId, setOpenId] = useState(""); const [armId, setArmId] = useState("");
  const [page, setPage] = useState(1); // 分页：后端已回全量，这里只切窗口，不加假请求
  const feedRef = useRef<HTMLDivElement | null>(null);
  const refresh = () => api<MemCfgUi>("/memory/config").then((c) => { setCfg(c); setUrl(c.url); setScope(c.scope); }).catch((e) => onError(e.message));
  const loadList = async () => { setListErr(""); try { const r = await api<{ items: MemItemUi[] }>("/memory/list"); setItems(r.items); } catch (e: any) { setListErr(e.message); setItems([]); } };
  useEffect(() => {
    refresh(); loadList();
    const onWs = () => { setItems(null); refresh(); loadList(); }; // 工作区切换后 scope/列表要跟着换
    window.addEventListener("pi:refresh", onWs);
    return () => window.removeEventListener("pi:refresh", onWs);
  }, []);
  const saveGlobal = () => { if (!cfg || url === cfg.url) return; fetch(base + "/memory/global", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ url }) }).then(refresh).catch((e) => onError(e.message)); };
  const saveProject = (enabled: boolean, sc: string) => fetch(base + "/memory/project", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled, scope: sc }) }).then(refresh).catch((e) => onError(e.message));
  // unslop：安静两段删除——第一次点「删除」只 arm，再点「确认删除」才发请求；不再弹 uiConfirm 全屏框
  const remove = async (id: string) => {
    try { const r = await fetch(`${base}/memory/item?id=${encodeURIComponent(id)}`, { method: "DELETE" }); const d = await r.json(); if (!r.ok) throw new Error(d.error ?? "删除失败"); setItems((x) => (x ?? []).filter((i) => i.id !== id)); if (openId === id) setOpenId(""); } catch (e: any) { onError(e.message); }
  };
  const add = async () => {
    if (!draft.trim() || saving) return;
    setSaving(true);
    try { const r = await fetch(base + "/memory/add", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: draft.trim() }) }); const d = await r.json(); if (!r.ok) throw new Error(d.error ?? "写入失败"); setDraft(""); setTimeout(loadList, 800); } catch (e: any) { onError(e.message); } finally { setSaving(false); }
  };
  // 自动归类：抽取端写入【分类|功能】或【分类/功能】前缀；无标签的走正则兜底
  const topicOf = (m: string) => {
    const t = /^【([^|/】]+)[|/][^】]*】/.exec(m)?.[1]?.trim();
    if (t) return t;
    return /SQL|Oracle|分页|ROWNUM|FETCH|数据库|索引/.test(m) ? "其他" : /流程|工单|评审|验收|提交|MR|阶段/.test(m) ? "流程" : /日志|排查|Kibana|ES/.test(m) ? "其他" : /部署|环境|路径|端口|配置|脚本|工具/.test(m) ? "环境" : "其他";
  };
  const featureOf = (m: string) => /^【[^|/】]+[|/]([^】]+)】/.exec(m)?.[1]?.trim() ?? "";
  const strip = (m: string) => m.replace(/^【[^】]+】\s*/, "");
  const filtered = (items ?? []).filter((it) => { const q = query.trim().toLowerCase(); return (!q || it.memory.toLowerCase().includes(q)) && (!topic || topicOf(it.memory) === topic); });
  // 分页窗口：50/页——300 条 6 页；搜索/分类变化回第 1 页；删到尾页空了夹回最后一页
  const PER = 50;
  const pages = Math.max(1, Math.ceil(filtered.length / PER));
  const cur = Math.min(page, pages);
  const start = (cur - 1) * PER;
  const pageItems = filtered.slice(start, start + PER);
  useEffect(() => { setPage(1); }, [query, topic]);
  useEffect(() => { if (page > pages) setPage(pages); }, [page, pages]);
  const goPage = (p: number) => {
    setPage(p);
    requestAnimationFrame(() => feedRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };
  const topics = useMemo(() => {
    const t = new Map<string, number>();
    for (const it of items ?? []) { const k = topicOf(it.memory); t.set(k, (t.get(k) ?? 0) + 1); }
    return [...t.entries()].sort((a, b) => b[1] - a[1]);
  }, [items]);
  return <section className="page">
    <div className="idx-head">
      <h1>记忆<em>{items?.length ?? "—"}</em></h1>
      <span className="idx-sub">{cfg ? (cfg.active ? "mem0 · 已启用" : "mem0 · 未启用") : "…"}</span>
      <button className="gear" aria-label="记忆设置" aria-expanded={drawer} onClick={() => setDrawer(!drawer)}>配置</button>
    </div>
    {drawer && <div className="cfg-drawer">
      <button className={cfg?.active ? "switch on" : "switch"} aria-label="项目记忆开关" onClick={() => saveProject(!(cfg?.enabled ?? false), scope)}><i/></button>
      <span className={cfg?.active ? "pill ok" : "pill warn"}>{cfg?.active ? "已启用" : "未启用"}</span>
      <label>mem0<input placeholder="http://127.0.0.1:8050" value={url} onChange={(e) => setUrl(e.target.value)} onBlur={saveGlobal}/></label>
      <label>scope<input className={scope ? "" : "mem-scope-inherited"} placeholder={cfg?.resolvedScope || "项目名"} title={scope ? "" : `未单独配置，继承项目名 ${cfg?.resolvedScope || ""}`} value={scope} onChange={(e) => setScope(e.target.value)} onBlur={() => saveProject(cfg?.enabled ?? false, scope)}/></label>
      <p className="cfg-note">{cfg?.resolvedScope ? (scope ? `生效 ${cfg.resolvedScope}` : `生效 ${cfg.resolvedScope}（继承项目名）`) : "填写 mem0 地址并打开开关后生效"}</p>
    </div>}
    <p className="spec-hint">会话冷启动注入；对话里含「记住 / 以后 / 纠正」的消息自动沉淀，也可在列表下方手动添加。按项目 scope 隔离。</p>
    <div className="tool wide">
      <input aria-label="搜索记忆" placeholder="搜索记忆…" value={query} onChange={(e) => setQuery(e.target.value)}/>
    </div>
    {topics.length > 0 && <div className="cats">
      <button className={topic === "" ? "on" : ""} onClick={() => setTopic("")}>全部<i>{items?.length ?? 0}</i></button>
      {topics.map(([k, n]) => <button key={k} className={topic === k ? "on" : ""} onClick={() => setTopic(topic === k ? "" : k)}>{k}<i>{n}</i></button>)}
    </div>}
    {listErr && <p className="pill warn">{listErr}</p>}
    {items !== null && !filtered.length && !listErr && <p className="mem-empty">{query || topic ? "没有匹配的记忆" : "暂无记忆——对话里说「记住：…」或在下面手动添加"}</p>}
    <div className="feed" ref={feedRef}>
      {pageItems.map((it, i) => <div className={`frow${openId === it.id ? " open" : ""}`} key={it.id} onClick={() => setOpenId(openId === it.id ? "" : it.id)} role="button" tabIndex={0} aria-expanded={openId === it.id} onKeyDown={(e) => { if (e.key === "Enter") setOpenId(openId === it.id ? "" : it.id); }}>
        <span className="no">{String(start + i + 1).padStart(2, "0")}</span>
        <span className="tag">{topicOf(it.memory)}</span>
        <p className="txt">{strip(it.memory)}</p>
        <button className={`del${armId === it.id ? " arm" : ""}`} aria-label="删除这条记忆" onClick={(e) => { e.stopPropagation(); if (armId === it.id) { remove(it.id); setArmId(""); } else setArmId(it.id); }}>{armId === it.id ? "确认删除" : "删除"}</button>
        {openId === it.id && <div className="meta">
          {featureOf(it.memory) && <span>功能：{featureOf(it.memory)}</span>}
          <span>来源：{it.attributedTo === "assistant" ? "助手沉淀" : "用户/手动"}</span>
          {it.ticket ? <span>工单：{it.ticket}</span> : null}
          {it.createdAt ? <span>写入：{new Date(it.createdAt).toLocaleString()}</span> : null}
          {cfg?.resolvedScope ? <span>scope：{cfg.resolvedScope}</span> : null}
          <span>id：{it.id}</span>
        </div>}
      </div>)}
    </div>
    {pages > 1 && <nav className="pager" aria-label="记忆列表分页">
      <button disabled={cur <= 1} onClick={() => goPage(cur - 1)}>← 上一页</button>
      <span className="pg-ind">{cur} / {pages}</span>
      <button disabled={cur >= pages} onClick={() => goPage(cur + 1)}>下一页 →</button>
      <span className="pg-range">{start + 1}–{Math.min(start + PER, filtered.length)} / {filtered.length}</span>
    </nav>}
    <div className="tool add-bar">
      <input aria-label="手动添加记忆" placeholder="手动添加一条记忆，回车写入…" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") add(); }} disabled={!cfg?.active}/>
      <button className="add primary" disabled={!draft.trim() || saving || !cfg?.active} onClick={add}>{saving ? "写入中…" : "添加"}</button>
    </div>
  </section>;
}

// ponytail: mini md 渲染器——标题/表格/代码块/列表/粗体，覆盖设计文档的 90%；要 mermaid/嵌套再引 react-markdown

export function KnowledgePanel({ onError }: { onError: (e: string) => void }) {
  const [scope, setScope] = useState(""); const [raw, setRaw] = useState("");
  const [files, setFiles] = useState<{ dir: string; files: string[] } | null>(null);
  const [openPath, setOpenPath] = useState("");
  const [activeFile, setActiveFile] = useState("");
  const [fileView, setFileView] = useState<{ path: string; content: string } | null>(null);
  const [query, setQuery] = useState("");
  const [dom, setDom] = useState("");
  const load = () => api<{ scope: string; raw: string }>("/knowledge/index").then((d) => { setScope(d.scope); setRaw(d.raw); }).catch((e) => onError(e.message));
  useEffect(() => {
    load();
    const onWs = () => { setFiles(null); setOpenPath(""); setActiveFile(""); setFileView(null); setDom(""); load(); }; // 工作区切换后索引/文件列表要跟着换
    window.addEventListener("pi:refresh", onWs);
    return () => window.removeEventListener("pi:refresh", onWs);
  }, []);
  // 解析 _index.md：### 节分组 + `- 名称 → 路径（说明） [域:x]`；无 → 的约定 bullet 不是条目
  const sections = useMemo(() => {
    const out: { title: string; items: { name: string; path: string; desc: string; domains: string[] }[] }[] = [];
    let cur: { title: string; items: { name: string; path: string; desc: string; domains: string[] }[] } | null = null;
    for (const l of raw.split("\n")) {
      if (l.startsWith("### ")) { cur = { title: l.replace(/^#+\s*/, ""), items: [] }; out.push(cur); }
      else if (l.startsWith("- ") && cur) {
        // 路径可含全角括号（如 HLKCRM-3823（新客）），desc 取最后一个（ 之后——正则会提前截断
        const domains = (/\[域:([^\]]+)\]/.exec(l)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        const line = l.replace(/\s*\[域:([^\]]+)\]\s*$/, "").slice(2);
        const arrow = line.indexOf(" → ");
        if (arrow < 0) continue;
        const name = line.slice(0, arrow).trim();
        const rest = line.slice(arrow + 3).trim();
        let path = rest, desc = "";
        const pi = rest.lastIndexOf("（");
        if (pi >= 0) { path = rest.slice(0, pi).trim(); desc = rest.slice(pi + 1).replace(/）$/, "").trim(); }
        if (path) cur.items.push({ name, path, desc, domains });
      }
    }
    return out;
  }, [raw]);
  const openFiles = (path: string) => {
    const dir = path.includes("*") ? path.split("*")[0].replace(/\/[^/]*$/, "") : path.endsWith(".md") ? path : path.replace(/\/$/, "");
    api<{ files: string[] }>(`/knowledge/files?dir=${encodeURIComponent(dir)}`).then((d) => { setFiles({ dir, files: d.files }); setOpenPath(path); setActiveFile(""); }).catch((e) => onError(e.message));
  };
  const toggleFiles = (path: string) => { if (openPath === path) { setFiles(null); setOpenPath(""); } else openFiles(path); };
  const openFile = (dir: string, f: string) => {
    api<{ content: string }>(`/knowledge/file?path=${encodeURIComponent(`${dir}/${f}`)}`).then((d) => { setFileView({ path: `${dir}/${f}`, content: d.content }); setActiveFile(f); }).catch((e) => onError(e.message));
  };
  const q = query.trim().toLowerCase();
  const shownSections = sections.map((s) => ({ ...s, items: s.items.filter((e) => (!q || `${e.name} ${e.path} ${e.desc}`.toLowerCase().includes(q)) && (!dom || e.domains.includes(dom))) })).filter((s) => s.items.length);
  const total = sections.reduce((n, s) => n + s.items.length, 0);
  const doms = useMemo(() => {
    const t = new Map<string, number>();
    for (const s of sections) for (const e of s.items) for (const d of e.domains) t.set(d, (t.get(d) ?? 0) + 1);
    return [...t.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [sections]);
  return <section className="page">
    <div className="idx-head">
      <h1>知识库<em>{total || "—"}</em></h1>
      <span className="idx-sub">knowledge/_index.md · {scope || "…"}</span>
    </div>
    {!!sections.length && <div className="tool wide"><input aria-label="搜索知识" placeholder="搜索功能 / 路径 / 说明…" value={query} onChange={(e) => setQuery(e.target.value)}/></div>}
    {!!doms.length && <div className="cats">
      <button className={dom === "" ? "on" : ""} onClick={() => setDom("")}>全部域<i>{total}</i></button>
      {doms.map(([d, n]) => <button key={d} className={dom === d ? "on" : ""} onClick={() => setDom(dom === d ? "" : d)}>/{d}<i>{n}</i></button>)}
    </div>}
    {!sections.length && <p className="mem-empty">当前项目暂无知识索引——在 pi-workflows/projects/{scope}/knowledge/_index.md 建立后自动显示</p>}
    {!!sections.length && !shownSections.length && <p className="mem-empty">没有匹配的知识条目</p>}
    {shownSections.map((sec) => <div key={sec.title} className="ksec">
      <div className="sec"><span>{sec.title}</span><span className="n">{sec.items.length}</span></div>
      <div className="feed">
        {sec.items.map((e, i) => {
          const opened = openPath === e.path;
          return <div className={`frow kb${opened ? " open" : ""}`} key={`${e.path}:${i}`} role="button" tabIndex={0} aria-expanded={opened} onClick={() => toggleFiles(e.path)} onKeyDown={(ev) => { if (ev.key === "Enter") toggleFiles(e.path); }}>
            <span className="no">{String(i + 1).padStart(2, "0")}</span>
            <div className="kb-main">
              <span className="kb-name">{e.name}</span>
              {e.desc && <p className="kb-desc">{e.desc}</p>}
              <div className="kb-path">
                <code>{e.path}</code>
                {e.domains.map((d) => <button key={d} className={`dtag${dom === d ? " on" : ""}`} title={`过滤域 ${d}`} onClick={(ev) => { ev.stopPropagation(); setDom(dom === d ? "" : d); }}>/{d}</button>)}
              </div>
              {opened && files && !!files.files.length && <div className="kb-files">
                {files.files.map((f) => <button key={f} className={activeFile === f ? "on" : ""} onClick={(ev) => { ev.stopPropagation(); openFile(files.dir, f); }}>{f}</button>)}
              </div>}
              {opened && files && !files.files.length && <p className="kb-nofiles">{e.path.includes("*") || e.path.endsWith(".java") ? "代码入口路径（无配套 .md，以 Controller 为起点读代码）" : "本地 repo 未找到该目录下的 .md 文档（可能未拉取或仅存于 worktree）"}</p>}
            </div>
          </div>;
        })}
      </div>
    </div>)}
    {fileView && <div className="modal-overlay" onClick={() => setFileView(null)}>
      <div className="modal kb-modal" role="dialog" aria-label="文档内容" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><strong>{fileView.path}</strong><button className="modal-x" aria-label="关闭" onClick={() => setFileView(null)}>×</button></div>
        <div className="kb-doc" dangerouslySetInnerHTML={{ __html: renderMd(fileView.content) }}/>
      </div>
    </div>}
  </section>;
}

type ApiTestCfg = { baseUrl?: string; loginPath?: string; userKey?: string; passKey?: string; extraBody?: string; tokenField?: string; tokenHeader?: string; tokenPrefix?: string; probePath?: string; userEnv?: string; passEnv?: string };

function ApiTestCard({ onError }: { onError: (e: string) => void }) {
  const [cfg, setCfg] = useState<ApiTestCfg | null>(null);
  const [credReady, setCredReady] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<ApiTestCfg>({});
  const [steps, setSteps] = useState<{ step: string; ok: boolean; message: string }[] | null>(null);
  const [testing, setTesting] = useState(false);
  useEffect(() => { setSteps(null); api<{ cfg: ApiTestCfg | null; credReady: boolean }>("/apitest").then((d) => { setCfg(d.cfg); setCredReady(d.credReady); }).catch((e) => onError(e.message)); }, []);
  window.addEventListener("pi:refresh", () => { api<{ cfg: ApiTestCfg | null; credReady: boolean }>("/apitest").then((d) => { setCfg(d.cfg); setCredReady(d.credReady); }).catch(() => {}); });
  const save = async () => {
    try { const r = await api<{ ok: boolean; cfg: ApiTestCfg }>("/apitest", { cfg: draft }); setCfg(r.cfg); setEditing(false); window.dispatchEvent(new Event("pi:refresh")); }
    catch (e: any) { onError(e.message); }
  };
  const runTest = async () => { setTesting(true); setSteps(null); try { const r = await api<{ ok: boolean; steps: { step: string; ok: boolean; message: string }[] }>("/apitest/test", {}); setSteps(r.steps); } catch (e: any) { onError(e.message); } finally { setTesting(false); } };
  const F = (k: keyof ApiTestCfg, label: string, ph: string) => <label>{label}<input value={(draft[k] as string) ?? ""} placeholder={ph} onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))}/></label>;
  return <div className="row-card" style={{marginBottom:14}}>
    <div className="row-body">
      <div><strong>接口测试（api-test）</strong>
        {!cfg ? <span className="pill warn">未配置</span> : credReady ? <span className="pill ok">凭据就绪</span> : <span className="pill warn">缺 {(cfg.userEnv ?? "USER_ENV")}/{(cfg.passEnv ?? "PASS_ENV")}</span>}
      </div>
      {cfg && <code>{cfg.baseUrl}{cfg.loginPath}</code>}
      {!cfg && <p>配置后 tester 角色可登录测试环境实测接口。账号密码写 ~/.pi/workspaces/.env（按项目命名，如 TEST_HLK_USER/TEST_HLK_PASS）。</p>}
      {editing ? <div className="apitest-form">
        {F("baseUrl", "baseUrl", "https://develop.meiguanjia.net")}
        {F("loginPath", "登录接口", "/api/auth/login")}
        {F("userEnv", "账号环境变量名", "TEST_HLK_USER")}
        {F("passEnv", "密码环境变量名", "TEST_HLK_PASS")}
        {F("userKey", "账号字段名", "username（此项目用 mobile）")}
        {F("passKey", "密码字段名", "password")}
        {F("extraBody", "额外登录参数(JSON)", '{"sn":"...","clientId":"touch","deviceType":"windows"}')}
        {F("tokenField", "token字段路径", "data.token")}
        {F("probePath", "探活只读接口（可选）", "/api/xxx/detail")}
        <div style={{display:"flex",gap:8}}><button className="primary" onClick={save}>保存</button><button onClick={() => setEditing(false)}>取消</button></div>
      </div> : <div style={{display:"flex",gap:8,marginTop:8}}>
        <button onClick={() => { setDraft(cfg ?? {}); setEditing(true); }}>{cfg ? "编辑配置" : "去配置"}</button>
        {cfg && <button onClick={runTest} disabled={testing}>{testing ? "测试中…" : "测试登录"}</button>}
      </div>}
      {steps && <div className="apitest-steps">{steps.map((s) => <p key={s.step}>{s.ok ? "✓" : "✕"} {s.step}：{s.message}</p>)}</div>}
    </div>
  </div>;
}

export function McpPanel({ onError }: { onError: (e: string) => void }) {
  const [items, setItems] = useState<Mcp[]>([]); const [status, setStatus] = useState<Record<string, string>>({});
  const refresh = () => api<Mcp[]>("/mcp").then(setItems).catch((e) => onError(e.message)); useEffect(() => { refresh(); }, []);
  const toggle = (m: Mcp) => api("/mcp/toggle", { name: m.name, enabled: !m.enabled }).then(refresh).catch((e) => onError(e.message));
  const test = async (m: Mcp) => { setStatus((s) => ({ ...s, [m.name]: "测试中…" })); try { const r = await api<{ ok: boolean; message: string }>("/mcp/test", { name: m.name }); setStatus((s) => ({ ...s, [m.name]: `${r.ok ? "✓" : "✕"} ${r.message}` })); } catch (e: any) { setStatus((s) => ({ ...s, [m.name]: `! ${e.message}` })); } };
  return <section className="page"><div className="notice"><span>◇</span><div><b>项目级 MCP</b><p>启停会销毁旧会话；新会话按当前工作区的 workspace.json 加载 enabled connector。</p></div></div><ApiTestCard onError={onError}/><div className="list">{items.map((m) => <article className="row-card" key={m.name}><button className={m.enabled ? "switch on" : "switch"} onClick={() => toggle(m)} aria-label={`${m.name} 开关`}><i/></button><div className="row-body"><div><strong>{m.name}</strong><span className={m.envReady ? "pill ok" : "pill warn"}>{m.envReady ? "凭据就绪" : `缺 ${m.env}`}</span></div><code>{m.path}</code><p>{status[m.name] ?? (m.enabled ? "已启用" : "已停用")}</p>
{!m.envReady && m.env && <p className="env-hint">在 ~/.pi/workspaces/.env 添加：<code>{m.env}=&lt;你的token&gt;</code> 保存后重启 kernel</p>}</div><button onClick={() => test(m)}>连接测试</button></article>)}</div></section>;
}

export function Providers({ onError }: { onError: (e: string) => void }) {
  const [items, setItems] = useState<Provider[]>([]);
  const [def, setDef] = useState<{ defaultProvider: string; defaultModel: string }>({ defaultProvider: "", defaultModel: "" });
  const [status, setStatus] = useState<Record<string, string>>({});
  // P2.2 统一表单：新增与编辑共用一个窗口——编辑=预填现值+名称锁定；key 编辑模式留空=不变
  const [form, setForm] = useState<null | { mode: "add" | "edit"; name: string; key: string; url: string; api: Provider["api"]; models: { id: string; contextWindow?: number; maxTokens?: number }[] }>(null);
  const [modelDraft, setModelDraft] = useState(""); const [discovering, setDiscovering] = useState(false);
  const refresh = () => api<Provider[]>("/providers").then(setItems).catch((e) => onError(e.message)); useEffect(() => { refresh(); refreshDef(); }, []);
  const refreshDef = () => api<{ defaultProvider: string; defaultModel: string }>("/settings").then((x) => setDef({ defaultProvider: x.defaultProvider, defaultModel: x.defaultModel })).catch(() => {});
  const patchForm = (p: Partial<NonNullable<typeof form>>) => setForm((x) => (x ? { ...x, ...p } : x));
  const openAdd = () => setForm({ mode: "add", name: "", key: "", url: "", api: "openai-completions", models: [] });
  const openEdit = (p: Provider) => setForm({ mode: "edit", name: p.name, key: "", url: p.baseUrl ?? "", api: p.api, models: p.models.map((m) => ({ id: m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens })) });
  const closeForm = () => { setForm(null); setModelDraft(""); };
  const test = async (name: string) => { setStatus((x) => ({ ...x, [name]: "测试中…" })); try { const r = await api<{ ok: boolean; message: string }>("/providers/test", { name }); setStatus((x) => ({ ...x, [name]: `${r.ok ? "✓" : "✕"} ${r.message}` })); } catch (e: any) { setStatus((x) => ({ ...x, [name]: `! ${e.message}` })); } };
  const fetchModels = async (name: string) => { setStatus((x) => ({ ...x, [name]: "获取模型中…" })); try { const r = await api<{ count: number; endpoint: string }>("/providers/models", { name }); setStatus((x) => ({ ...x, [name]: `✓ 已获取 ${r.count} 个模型` })); await refresh(); } catch (e: any) { setStatus((x) => ({ ...x, [name]: `! ${e.message}` })); } };
  const addManualModel = () => { const id = modelDraft.trim(); if (id && form && !form.models.some((m) => m.id === id)) patchForm({ models: [...form.models, { id }] }); setModelDraft(""); };
  const discover = async () => { if (!form) return; setDiscovering(true); try { const r = await api<{ baseUrl: string; models: string[] }>("/providers/discover", { baseUrl: form.url, apiKey: form.key, api: form.api }); patchForm({ url: r.baseUrl, models: r.models.map((id) => ({ id })) }); } catch (e: any) { onError(e.message); } finally { setDiscovering(false); } };
  const setDefaultModel = async (provider: string, model: string) => { try { await api("/settings", { defaultProvider: provider, defaultModel: model }); await refreshDef(); } catch (e: any) { onError(e.message); } };
  const setDefaultProvider = async (provider: string) => { const first = items.find((x) => x.name === provider)?.models[0]; try { await api("/settings", { defaultProvider: provider, defaultModel: first?.id ?? "" }); await refreshDef(); } catch (e: any) { onError(e.message); } };
  const save = async () => {
    if (!form) return;
    const body: Record<string, unknown> = { name: form.name.trim(), baseUrl: form.url.trim(), api: form.api, models: form.models };
    if (form.mode === "add" || form.key) body.apiKey = form.key;
    try { await api("/providers", body); closeForm(); window.dispatchEvent(new Event("pi:refresh")); refresh(); } catch (e: any) { onError(e.message); }
  };
  return <section className="page">
    <div className="notice"><span>⊕</span><div><b>AI 供应商</b><p>密钥写入 ~/.pi/agent/auth.json（pi 引擎真源）；模型目录来自 models-store.json。</p></div></div>
    {form ? <div className="provider-form-shell">
      <div className="provider-form-head"><div><h2>{form.mode === "add" ? "添加模型供应商" : `编辑供应商 · ${form.name}`}</h2><p>{form.mode === "add" ? "配置一个自定义 API 端点和初始模型。" : "改地址/格式后模型目录保留；可增删模型或改上下文与输出。"}</p></div><button aria-label="关闭" onClick={closeForm}>×</button></div>
      <div className="provider-form-body">
        <label><span>名称（供应商 ID）</span><input placeholder="如：zhipu-glm" value={form.name} disabled={form.mode === "edit"} title={form.mode === "edit" ? "名称是供应商身份，不可改；如需换名请新建" : undefined} onChange={(e) => patchForm({ name: e.target.value })}/></label>
        <label><span>Base URL</span><input placeholder="https://api.example.com/v1" value={form.url} onChange={(e) => patchForm({ url: e.target.value })}/></label>
        <label><span>API Key</span><input type="password" placeholder={form.mode === "add" ? "输入 API Key" : "不填 = 保持现有 Key 不变"} value={form.key} onChange={(e) => patchForm({ key: e.target.value })}/></label>
        <label><span>API 格式</span><select value={form.api} onChange={(e) => patchForm({ api: e.target.value as Provider["api"], ...(form.mode === "add" ? { models: [] } : {}) })}><option value="anthropic-messages">Anthropic Messages (/v1/messages)</option><option value="openai-completions">Chat Completions (/chat/completions)</option><option value="openai-responses">Responses (/responses)</option></select></label>
        <div className="model-builder">
          <div className="model-builder-head"><div><strong>{form.mode === "add" ? "初始模型" : "模型目录"}</strong><small>{form.models.length} 个</small></div>{form.api !== "anthropic-messages" && <button onClick={discover} disabled={!form.url || !form.key || discovering} title={form.mode === "edit" && !form.key ? "现有 Key 不可读——自动获取需重新粘贴一次 Key；不填 Key 也可直接保存只改地址" : undefined}>{discovering ? "获取中…" : "自动获取模型"}</button>}</div>
          <div className="model-input"><input placeholder="输入模型 ID，如 gpt-5.6" value={modelDraft} onChange={(e) => setModelDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addManualModel(); } }}/><button onClick={addManualModel} disabled={!modelDraft.trim()}>+ 添加模型</button></div>
          <div className="model-list">{form.models.map((m) => <div className="model-row" key={m.id}><code>{m.id}</code><input className="ctx-input" type="number" placeholder="上下文 128000" value={m.contextWindow ?? ""} onChange={(e) => patchForm({ models: form.models.map((x) => x.id === m.id ? { ...x, contextWindow: Number(e.target.value) || undefined } : x) })}/><input className="ctx-input" type="number" placeholder="输出 16384" value={m.maxTokens ?? ""} onChange={(e) => patchForm({ models: form.models.map((x) => x.id === m.id ? { ...x, maxTokens: Number(e.target.value) || undefined } : x) })}/><button aria-label={`删除 ${m.id}`} onClick={() => patchForm({ models: form.models.filter((x) => x.id !== m.id) })}>×</button></div>)}{!form.models.length && <p>{form.mode === "add" ? "还没有模型。可手动添加，或从 OpenAI 兼容端点自动获取。" : "模型目录为空——保存将保留服务端现存目录，或在上方手动添加。"}</p>}</div>
        </div>
      </div>
      <div className="provider-form-foot"><p><span>i</span> {form.mode === "add" ? "添加供应商前，请至少添加一个模型。" : "Key 留空 = 保持不变；保存后新会话生效。"}</p><div><button onClick={closeForm}>取消</button><button className="primary" onClick={save} disabled={form.mode === "add" ? (!form.name.trim() || !form.url.trim() || !form.key || !form.models.length) : (!form.url.trim() || (!form.key && !(items.find((x) => x.name === form.name)?.hasKey)))}>{form.mode === "add" ? "添加供应商" : "保存修改"}</button></div></div>
    </div>
    : <div className="create-bar"><button className="primary" onClick={openAdd}>+ 新增供应商</button></div>}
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
        <button className="plink" onClick={() => openEdit(p)}>编辑</button>
      </div>
    </article>)}</div>
  </section>;
}

export function SkillsPanel({ onError }: { onError: (e: string) => void }) {
  const [items, setItems] = useState<{ name: string; description: string; enabled: boolean }[]>([]);
  const refresh = () => api<{ name: string; description: string; enabled: boolean }[]>("/skills").then(setItems).catch((e) => onError(e.message));
  useEffect(() => { refresh(); }, []);
  const toggle = (s2: any) => api("/skills/toggle", { name: s2.name, enabled: !s2.enabled }).then(refresh).catch((e) => onError(e.message));
  return <section className="page"><div className="notice"><span>✦</span><div><b>团队技能库</b><p>来自 pi-workflows/_shared/skills（MR 评审后生效）；启停销毁旧会话，下次召唤生效。</p></div></div><div className="list">{items.map((s) => <article className="row-card" key={s.name}><button className={s.enabled ? "switch on" : "switch"} onClick={() => toggle(s)} aria-label={`${s.name} 开关`}><i/></button><div className="row-body"><div><strong>{s.name}</strong><span className={s.enabled ? "pill ok" : "pill warn"}>{s.enabled ? "已启用" : "已停用"}</span></div><p>{s.description}</p></div></article>)}</div></section>;
}

const Stat = ({ label, value }: { label: string; value: number }) => <div className="stat"><strong>{value}</strong><span>{label}</span></div>;
