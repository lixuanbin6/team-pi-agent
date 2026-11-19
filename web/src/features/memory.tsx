// v8-P2 自 panels.tsx 拆出：memory
import { useEffect, useMemo, useRef, useState } from "react";
import { api, base } from "../api";
import type { Mcp, Provider, Role, Task } from "../ui";
import { uiConfirm, uiPrompt, uiPick } from "../ui";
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
