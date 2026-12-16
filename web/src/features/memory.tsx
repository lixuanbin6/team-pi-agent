// v8-P2 自 panels.tsx 拆出：memory；治理批次2（F2-4/F2-5/G4）：healthy 探测条、语义搜索、服务端真分页、kind 徽标
import { useEffect, useMemo, useRef, useState } from "react";
import { api, base, authHeaders } from "../api";
import type { Mcp, Provider, Role, Task } from "../ui";
import { uiConfirm, uiPrompt, uiPick } from "../ui";
import { onSSE } from "../lib/sse";
import "./memory.css"; // 设置中心分区页私有样式（公共骨架见 style.css「设置中心分区页公共样式」）
export function MemoryPanel({ onError }: { onError: (e: string) => void }) {
  type MemCfgUi = { url: string; enabled: boolean; scope: string; resolvedScope: string; active: boolean; healthy: boolean };
  type MemItemUi = { id: string; memory: string; ticket?: string; attributedTo?: string; createdAt?: string; kind?: string; at?: string; hits?: number };
  type MemPageUi = { items: MemItemUi[]; page: number; pageSize: number; total: number; hasMore: boolean };
  const PER = 50; // 与后端默认一致；后端上限 2000（hasMore+total 提示该清理了）
  const [cfg, setCfg] = useState<MemCfgUi | null>(null);
  const [url, setUrl] = useState(""); const [scope, setScope] = useState("");
  const [list, setList] = useState<MemPageUi | null>(null); // 服务端分页（F2-5：不再前端全量+截断）
  const [hits, setHits] = useState<MemItemUi[] | null>(null); // 语义搜索结果（非 null = 搜索态）
  const [searching, setSearching] = useState(false);
  const [listErr, setListErr] = useState("");
  const [draft, setDraft] = useState(""); const [saving, setSaving] = useState(false);
  // F3 记忆：抽取阶段态（后端 /memory/add 经 SSE 总线广播 排队→抽取中→完成/失败）；nonce 隔离多端，只认自己那单
  const [addStage, setAddStage] = useState<"" | "queued" | "extracting" | "done" | "failed">("");
  const [addErr, setAddErr] = useState("");
  const addSeq = useRef("");
  const [query, setQuery] = useState(""); const [q, setQ] = useState(""); // q=防抖后的生效关键词
  const [topic, setTopic] = useState("");
  const [drawer, setDrawer] = useState(false);
  const [openId, setOpenId] = useState(""); const [armId, setArmId] = useState("");
  const [page, setPage] = useState(1);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const searchSeq = useRef(0); // 过期搜索响应丢弃（快打字时旧慢请求不覆盖新结果）
  const refresh = () => api<MemCfgUi>("/memory/config").then((c) => { setCfg(c); setUrl(c.url); setScope(c.scope); }).catch((e) => onError(e.message));
  const loadList = async (p: number) => {
    setListErr("");
    try { setList(await api<MemPageUi>(`/memory/list?page=${p}&pageSize=${PER}`)); }
    catch (e: any) { setListErr(e.message); setList({ items: [], page: p, pageSize: PER, total: 0, hasMore: false }); }
  };
  useEffect(() => {
    refresh(); loadList(1);
    const onWs = () => { setPage(1); setList(null); setHits(null); refresh(); loadList(1); }; // 工作区切换后 scope/列表要跟着换
    window.addEventListener("pi:refresh", onWs);
    return () => window.removeEventListener("pi:refresh", onWs);
  }, []);
  // 语义搜索（治理批次2）：400ms 防抖——替换原前端子串过滤
  useEffect(() => { const t = setTimeout(() => setQ(query.trim()), 400); return () => clearTimeout(t); }, [query]);
  useEffect(() => {
    if (!q) { searchSeq.current++; setHits(null); setSearching(false); return; }
    const seq = ++searchSeq.current;
    setSearching(true);
    api<{ hits: MemItemUi[] }>("/memory/search", { query: q, limit: 12 })
      .then((r) => { if (seq === searchSeq.current) { setHits(r.hits); setSearching(false); } })
      .catch((e: any) => { if (seq === searchSeq.current) { setListErr(e.message); setHits([]); setSearching(false); } });
  }, [q]);
  const goPage = (p: number) => {
    setPage(p); loadList(p);
    requestAnimationFrame(() => feedRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };
  // F3：抽取阶段态——只接自己那单（reqId 匹配）；别人的添加帧不接管本地按钮（多端互不串台）
  useEffect(() => onSSE((d: any) => {
    if (d?.type !== "memory-add" || !addSeq.current || d.reqId !== addSeq.current) return;
    if (d.stage === "failed") setAddErr(String(d.reason ?? "写入失败")); // 后端已脱敏（不含地址/密钥）
    if (d.stage === "done" || d.stage === "failed") addSeq.current = ""; // 终态后不再接后续帧
    setAddStage(d.stage);
  }), []);
  const saveGlobal = () => { if (!cfg || url === cfg.url) return; fetch(base + "/memory/global", { method: "PUT", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ url }) }).then(refresh).catch((e) => onError(e.message)); };
  // F3：scope 变更前弹确认——说明影响面（切范围后旧记忆不可见但不删除）；取消则回显原值不改
  const saveScopeWithConfirm = async () => {
    if (!cfg || scope === cfg.scope) return;
    const desc = (s: string) => s || `继承项目名 ${cfg.resolvedScope || ""}`;
    const ok = await uiConfirm(`确认修改记忆 scope？影响面：改后记忆注入与手动添加都切到新范围（${desc(cfg.scope)} → ${desc(scope)}），旧范围的已有记忆不会迁移、将不再可见（不删除）；跨项目共享的内容也随之切换。`, { danger: false });
    if (ok) saveProject(cfg.enabled, scope); else setScope(cfg.scope);
  };
  const saveProject = (enabled: boolean, sc: string) => fetch(base + "/memory/project", { method: "PUT", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ enabled, scope: sc }) }).then(refresh).catch((e) => onError(e.message));
  // unslop：安静两段删除——第一次点「删除」只 arm，再点「确认删除」才发请求；不再弹 uiConfirm 全屏框
  const remove = async (id: string) => {
    try { const r = await fetch(`${base}/memory/item?id=${encodeURIComponent(id)}`, { method: "DELETE", headers: authHeaders() }); const d = await r.json(); if (!r.ok) throw new Error(d.error ?? "删除失败"); setHits((h) => (h ? h.filter((i) => i.id !== id) : h)); setList((l) => (l ? { ...l, items: l.items.filter((i) => i.id !== id), total: Math.max(0, l.total - 1) } : l)); if (openId === id) setOpenId(""); } catch (e: any) { onError(e.message); }
  };
  const add = async () => {
    if (!draft.trim() || saving) return;
    setSaving(true); setAddErr(""); setAddStage("queued");
    addSeq.current = Math.random().toString(36).slice(2, 10);
    try { const r = await fetch(base + "/memory/add", { method: "POST", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ text: draft.trim(), reqId: addSeq.current }) }); const d = await r.json(); if (!r.ok) throw new Error(d.error ?? "写入失败"); setAddStage("done"); addSeq.current = ""; setDraft(""); setTimeout(() => loadList(page), 800); } catch (e: any) { setAddStage("failed"); setAddErr(e.message); addSeq.current = ""; onError(e.message); } finally { setSaving(false); }
  };
  // 自动归类：抽取端写入【分类|功能】或【分类/功能】前缀；无标签的走正则兜底
  const topicOf = (m: string) => {
    const t = /^【([^|/】]+)[|/][^】]*】/.exec(m)?.[1]?.trim();
    if (t) return t;
    return /SQL|Oracle|分页|ROWNUM|FETCH|数据库|索引/.test(m) ? "其他" : /流程|工单|评审|验收|提交|MR|阶段/.test(m) ? "流程" : /日志|排查|Kibana|ES/.test(m) ? "其他" : /部署|环境|路径|端口|配置|脚本|工具/.test(m) ? "环境" : "其他";
  };
  const featureOf = (m: string) => /^【[^|/】]+[|/]([^】]+)】/.exec(m)?.[1]?.trim() ?? "";
  const strip = (m: string) => m.replace(/^【[^】]+】\s*/, "");
  const dateOf = (it: MemItemUi) => it.at || it.createdAt || ""; // G4：检索透传 at 优先，落库时间兕底
  const src = hits ?? list?.items ?? []; // 搜索态=命中集，否则=当前页
  const shown = src.filter((it) => !topic || topicOf(it.memory) === topic);
  const topics = useMemo(() => {
    const t = new Map<string, number>();
    for (const it of src) { const k = topicOf(it.memory); t.set(k, (t.get(k) ?? 0) + 1); }
    return [...t.entries()].sort((a, b) => b[1] - a[1]);
  }, [src]);
  const mem0Down = !!cfg?.active && cfg.healthy === false; // F2-4：ping 不通——注入与写入都不会生效
  return <section className="page">
    <header className="set-head">
      <strong>记忆<em className="mem-head-count">{hits ? hits.length : list?.total ?? list?.items?.length ?? "—"}</em></strong>
      <span className="set-hint" title={cfg ? "mem0 · 会话冷启动注入；对话含「记住/以后/纠正」自动沉淀，也可在列表下方手动添加；记忆按项目 scope 隔离" : "mem0 · 配置加载中"}>
        {cfg ? (!cfg.active ? "记忆服务未启用" : mem0Down ? "记忆服务不可达，注入与写入暂不生效" : "记忆服务已连接 · 对话里「记住 / 以后 / 纠正」自动沉淀") : "…"}
      </span>
      <div className="set-head-actions">
        <button className="gear" aria-label="记忆设置" aria-expanded={drawer} onClick={() => setDrawer(!drawer)}>配置</button>
      </div>
    </header>
    {mem0Down && <p className="mem-health-bad" role="status" title="mem0 服务 ping 不通，注入与手动添加都不会生效">⚠️ 记忆服务不可达，记忆未生效</p>}
    {drawer && <div className="cfg-drawer">
      <button className={cfg?.active ? "switch on" : "switch"} aria-label="项目记忆开关" onClick={() => saveProject(!(cfg?.enabled ?? false), scope)}><i/></button>
      <span className={cfg?.active ? "pill ok" : "pill warn"}>{cfg?.active ? "已启用" : "未启用"}</span>
      <label className="set-field">
        <span>服务地址<span className="set-hint" title="mem0 服务端地址，失焦自动保存到全局配置">失焦自动保存</span></span>
        <input placeholder="http://127.0.0.1:8050" value={url} onChange={(e) => setUrl(e.target.value)} onBlur={saveGlobal}/>
      </label>
      <label className="set-field">
        <span>作用域<span className="set-hint" title="scope：记忆按项目隔离的范围，未单独配置时继承项目名">按项目隔离</span></span>
        <input className={scope ? "" : "mem-scope-inherited"} placeholder={cfg?.resolvedScope || "项目名"} title={scope ? "" : `未单独配置，继承项目名 ${cfg?.resolvedScope || ""}`} value={scope} onChange={(e) => setScope(e.target.value)} onBlur={saveScopeWithConfirm}/>
      </label>
      <p className="cfg-note">{cfg?.resolvedScope ? (scope ? `生效 ${cfg.resolvedScope}` : `生效 ${cfg.resolvedScope}（继承项目名）`) : "填写服务地址并打开开关后生效"}</p>
    </div>}
    <div className="tool wide">
      <input aria-label="语义搜索记忆" placeholder="语义搜索记忆…（意思相近即可命中）" value={query} onChange={(e) => setQuery(e.target.value)}/>
    </div>
    {topics.length > 0 && <div className="cats">
      <button className={topic === "" ? "on" : ""} onClick={() => setTopic("")}>{hits ? "命中" : "全部"}<i>{hits ? hits.length : list?.total ?? 0}</i></button>
      {topics.map(([k, n]) => <button key={k} className={topic === k ? "on" : ""} onClick={() => setTopic(topic === k ? "" : k)}>{k}<i>{n}</i></button>)}
    </div>}
    {listErr && <p className="pill warn">{listErr}</p>}
    {searching && <p className="mem-empty">语义搜索中…</p>}
    {!searching && q && hits !== null && !hits.length && !listErr && <p className="mem-empty">无语义匹配</p>}
    {!q && list !== null && !list.total && !listErr && <div className="set-empty">
      <i aria-hidden="true">🧠</i>
      <strong>还没有记忆</strong>
      <p>对话里说「记住：…」会自动沉淀，也可以在下方手动添加一条。</p>
    </div>}
    {!searching && shown.length === 0 && src.length > 0 && <p className="mem-empty">没有匹配该分类的记忆</p>}
    <div className="feed" ref={feedRef}>
      {/* 记忆行 .frow.mem（修饰类，样式全在 memory.css）：chevron 指示 + 展开态「正文独占一行 / 元信息独立成行」；删除走 danger-btn 安静行内样式 */}
      {shown.map((it, i) => <div className={`frow mem${openId === it.id ? " open" : ""}`} key={it.id} onClick={() => setOpenId(openId === it.id ? "" : it.id)} role="button" tabIndex={0} aria-expanded={openId === it.id} onKeyDown={(e) => { if (e.key === "Enter") setOpenId(openId === it.id ? "" : it.id); }}>
        <i className="mem-chev" aria-hidden="true"/>
        <span className="no">{String(i + 1).padStart(2, "0")}</span>
        {it.kind === "correction" && <span className="pill info mem-kind">纠偏</span>}
        {it.kind === "convention" && <span className="pill ok mem-kind">约定</span>}
        {it.kind === "episodic" && <span className="pill mem-kind" title="工单过程性记忆：工单完结 30 天后可被 GC 清理">过程</span>}
        {/* §1 重要性评分：召回次数小标（仅列表接口 /memory/list 透传 hits；搜索结果不带召回小标；无召回不显示） */}
        {(it.hits ?? 0) > 0 && <span className="pill info mem-hits" title="注入排序按召回次数加权">召回 {it.hits} 次</span>}
        <span className="tag">{topicOf(it.memory)}</span>
        {dateOf(it) && <span className="mem-date">{dateOf(it).slice(0, 10)}</span>}
        <p className="txt">{strip(it.memory)}</p>
        <button className={`del danger-btn${armId === it.id ? " arm" : ""}`} aria-label="删除这条记忆" onClick={(e) => { e.stopPropagation(); if (armId === it.id) { remove(it.id); setArmId(""); } else setArmId(it.id); }}>{armId === it.id ? "确认删除" : "删除"}</button>
        {openId === it.id && <div className="mem-meta">
          <span className="mem-pair"><em>来源</em>{it.attributedTo === "assistant" ? "助手沉淀" : "用户/手动"}</span>
          {featureOf(it.memory) && <span className="mem-pair"><em>功能</em>{featureOf(it.memory)}</span>}
          {it.ticket ? <span className="mem-pair"><em>工单</em>{it.ticket}</span> : null}
          {dateOf(it) ? <span className="mem-pair"><em>写入时间</em>{new Date(dateOf(it)).toLocaleString()}</span> : null}
          {cfg?.resolvedScope ? <span className="mem-pair"><em>作用域</em>{cfg.resolvedScope}</span> : null}
          <button type="button" className="mem-id" title={`完整 id：${it.id}（点击复制）`} onClick={(e) => { e.stopPropagation(); navigator.clipboard?.writeText(it.id); }}>{it.id}</button>
        </div>}
      </div>)}
    </div>
    {!hits && list && list.total > 0 && <nav className="pager" aria-label="记忆列表分页">
      <button disabled={list.page <= 1} onClick={() => goPage(list.page - 1)}>← 上一页</button>
      <span className="pg-ind">第 {list.page} 页</span>
      <button disabled={!list.hasMore} onClick={() => goPage(list.page + 1)}>下一页 →</button>
      <span className="pg-range">{(list.page - 1) * list.pageSize + 1}–{Math.min(list.page * list.pageSize, list.total)} / 共 {list.total}{list.hasMore ? "+" : ""} 条</span>
    </nav>}
    <div className="tool add-bar">
      <input aria-label="手动添加记忆" placeholder="手动添加一条记忆，回车写入…" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") add(); }} disabled={!cfg?.active || mem0Down}/>
      <button className="add primary" disabled={!draft.trim() || saving || !cfg?.active || mem0Down} onClick={add}>{addStage === "done" ? "已完成" : addStage === "failed" ? "写入失败" : saving ? (addStage === "extracting" ? "抽取中…" : "排队中…") : "添加"}</button>
      {addStage === "failed" && addErr && <span className="pill warn" role="status">✕ {addErr}</span>}
    </div>
  </section>;
}
