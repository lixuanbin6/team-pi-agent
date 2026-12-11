// v8-P2 自 panels.tsx 拆出：knowledge
// F3 增强：_index.md textarea 编辑入口（打开记内容指纹，保存冲突检测绝不静默覆盖）；
// docs/ 扫描导入（显式触发，勾选后按追加入口同款格式落到所选小节）；预览截断提示（后端附 total/truncated）
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { renderMd } from "./_renderMd";
import "./knowledge.css"; // 设置中心分区页私有样式（公共骨架见 style.css「设置中心分区页公共样式」）

type ScanDoc = { title: string; path: string; summary: string; exists: boolean };

// 追加条目到指定小节（沿用 analyst 追加入口的行格式 `- 名称 → 路径（说明）`，防再错节）：
// 小节已存在 → 插到该节条目块末尾（下一个标题行前）；不存在 → 文末新开小节
export function appendEntries(raw: string, section: string, lines: string[]): string {
  const rows = raw.split("\n");
  const heading = rows.findIndex((l) => l.replace(/^#+\s*/, "").trim() === section);
  if (heading >= 0) {
    let at = heading + 1;
    while (at < rows.length && !/^#{1,6}\s/.test(rows[at])) at++;
    while (at > heading + 1 && rows[at - 1].trim() === "") at--; // 收掉节尾空行，新条目紧贴已有条目
    rows.splice(at, 0, ...lines);
    return rows.join("\n");
  }
  const nl = raw && !raw.endsWith("\n") ? "\n" : "";
  return `${raw}${nl}\n### ${section}\n${lines.join("\n")}\n`;
}

export function KnowledgePanel({ onError }: { onError: (e: string) => void }) {
  const [scope, setScope] = useState(""); const [raw, setRaw] = useState("");
  const [files, setFiles] = useState<{ dir: string; files: string[] } | null>(null);
  const [openPath, setOpenPath] = useState("");
  const [activeFile, setActiveFile] = useState("");
  const [fileView, setFileView] = useState<{ path: string; content: string; total?: number; truncated?: boolean } | null>(null);
  const [query, setQuery] = useState("");
  const [dom, setDom] = useState("");
  const [rawHash, setRawHash] = useState(""); // 当前索引内容指纹（保存冲突检测基准）
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState("");
  const [editHash, setEditHash] = useState("");
  const [conflict, setConflict] = useState<{ added: number; removed: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [scanDocs, setScanDocs] = useState<ScanDoc[] | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [importSection, setImportSection] = useState("");
  const load = () => api<{ scope: string; raw: string; hash?: string }>("/knowledge/index").then((d) => { setScope(d.scope); setRaw(d.raw); setRawHash(d.hash ?? ""); }).catch((e) => onError(e.message));
  useEffect(() => {
    load();
    const onWs = () => { setFiles(null); setOpenPath(""); setActiveFile(""); setFileView(null); setDom(""); setEditing(false); setImporting(false); load(); }; // 工作区切换后索引/文件列表要跟着换；编辑/导入态一并关掉（另一个文件）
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
    api<{ content: string; total?: number; truncated?: boolean }>(`/knowledge/file?path=${encodeURIComponent(`${dir}/${f}`)}`).then((d) => { setFileView({ path: `${dir}/${f}`, content: d.content, total: d.total, truncated: d.truncated }); setActiveFile(f); }).catch((e) => onError(e.message));
  };
  // F3：索引编辑器——打开时重新取原文+指纹（不用列表可能过期的 raw），保存走 PUT + 冲突检测
  const openEditor = () => {
    api<{ raw: string; hash: string }>("/knowledge/index").then((d) => { setEditText(d.raw); setEditHash(d.hash); setConflict(null); setEditing(true); }).catch((e) => onError(e.message));
  };
  const reloadEditor = () => {
    api<{ raw: string; hash: string }>("/knowledge/index").then((d) => { setEditText(d.raw); setEditHash(d.hash); setConflict(null); }).catch((e) => onError(e.message));
  };
  // 保存全文：409 → 记下差异概要弹冲突提示（不覆盖、不关闭编辑器）；成功 → 刷新列表态
  const saveIndex = (content: string, hash: string): Promise<boolean> =>
    api<{ ok: true; hash: string }>("/knowledge/index", { content, hash }, { method: "PUT" })
      .then((d) => { setRaw(content); setRawHash(d.hash); return true; })
      .catch((e: any) => {
        if (e.status === 409 && e.body && typeof e.body.current === "string") { setConflict(e.body.diff ?? { added: 0, removed: 0 }); return false; }
        onError(e.message); return false;
      });
  const saveEditor = async () => {
    setSaving(true);
    const ok = await saveIndex(editText, editHash);
    setSaving(false);
    if (ok) { setEditing(false); load(); }
  };
  // F3：docs/ 扫描导入——候选列出（已收录的不勾选并标注），勾选后按追加入口同款格式落到所选小节
  const openImport = () => {
    api<{ docs: ScanDoc[] }>("/knowledge/docs-scan").then((d) => {
      setScanDocs(d.docs); setChecked(new Set());
      setImportSection(sections.find((s) => s.title === "有文档的功能")?.title ?? sections[0]?.title ?? "有文档的功能");
      setImporting(true);
    }).catch((e) => onError(e.message));
  };
  const runImport = async () => {
    if (!scanDocs) return;
    const items = scanDocs.filter((d) => checked.has(d.path));
    if (!items.length) return;
    setSaving(true);
    const ok = await saveIndex(appendEntries(raw, importSection, items.map((d) => `- ${d.title} → ${d.path}${d.summary ? `（${d.summary}）` : ""}`)), rawHash);
    setSaving(false);
    if (ok) { setImporting(false); load(); }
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
      <span className="idx-actions">
        <button onClick={openEditor}>编辑索引</button>
        <button onClick={openImport}>从 docs/ 导入</button>
      </span>
    </div>
    {!!sections.length && <div className="tool wide"><input aria-label="搜索知识" placeholder="搜索功能 / 路径 / 说明…" value={query} onChange={(e) => setQuery(e.target.value)}/></div>}
    {!!doms.length && <div className="cats">
      <button className={dom === "" ? "on" : ""} onClick={() => setDom("")}>全部域<i>{total}</i></button>
      {doms.map(([d, n]) => <button key={d} className={dom === d ? "on" : ""} onClick={() => setDom(dom === d ? "" : d)}>/{d}<i>{n}</i></button>)}
    </div>}
    {!sections.length && <div className="set-empty">
      <i aria-hidden="true">📚</i>
      <strong>还没有知识索引</strong>
      <p title={`pi-workflows/projects/${scope}/knowledge/_index.md`}>在项目的 knowledge/_index.md 建立索引后自动显示，或点右上「从 docs/ 导入」快速收录仓库文档。</p>
    </div>}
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
        {fileView.truncated && <p className="kb-truncated" role="note">已截断，共 {fileView.total ?? "—"} 字</p>}
        <div className="kb-doc" dangerouslySetInnerHTML={{ __html: renderMd(fileView.content) }}/>
      </div>
    </div>}
    {editing && <div className="modal-overlay" onClick={() => { if (!saving) setEditing(false); }}>
      <div className="modal kb-modal kb-edit-modal" role="dialog" aria-label="编辑知识索引" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><strong>编辑知识索引 · knowledge/_index.md</strong><button className="modal-x" aria-label="关闭" onClick={() => setEditing(false)}>×</button></div>
        {conflict && <div className="kb-conflict" role="alert">
          <p>保存冲突：磁盘上的 _index.md 已被其他修改更新（+{conflict.added} / -{conflict.removed} 行）。本次未写入，你编辑的内容没有丢失，也不会被静默覆盖。</p>
          <div className="kb-conflict-act">
            <button onClick={reloadEditor}>重新加载磁盘内容（放弃本次修改）</button>
            <button onClick={() => setEditing(false)}>关闭</button>
          </div>
        </div>}
        <textarea className="kb-editor" aria-label="索引内容" value={editText} onChange={(e) => setEditText(e.target.value)} spellCheck={false}/>
        <div className="kb-edit-foot">
          <span className="kb-hint">全文编辑；保存时若索引已被他人修改会提示冲突，不会静默覆盖</span>
          <button disabled={saving} onClick={saveEditor}>{saving ? "保存中…" : "保存"}</button>
        </div>
      </div>
    </div>}
    {importing && <div className="modal-overlay" onClick={() => setImporting(false)}>
      <div className="modal kb-modal kb-import-modal" role="dialog" aria-label="从 docs 导入文档" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><strong>从仓库 docs/ 导入文档到索引</strong><button className="modal-x" aria-label="关闭" onClick={() => setImporting(false)}>×</button></div>
        {scanDocs && !scanDocs.length && <p className="mem-empty">仓库 docs/ 下没有找到 markdown 文档</p>}
        {scanDocs && !!scanDocs.length && <>
          <div className="kb-import-bar">
            <label htmlFor="kb-import-section">追加到小节</label>
            {sections.length
              ? <select id="kb-import-section" value={importSection} onChange={(e) => setImportSection(e.target.value)}>{sections.map((s) => <option key={s.title} value={s.title}>{s.title}</option>)}</select>
              : <input id="kb-import-section" value={importSection} onChange={(e) => setImportSection(e.target.value)}/>}
          </div>
          <div className="kb-import-list">
            {scanDocs.map((d) => <label key={d.path} className={`kb-import-row${d.exists ? " dup" : ""}`}>
              <input type="checkbox" aria-label={d.path} disabled={d.exists} checked={checked.has(d.path)} onChange={(ev) => { const n = new Set(checked); if (ev.target.checked) n.add(d.path); else n.delete(d.path); setChecked(n); }}/>
              <div className="kb-imp-main">
                <span className="kb-imp-title">{d.title}{d.exists && <em className="kb-dup-tag" title="该路径已在索引中，默认不勾选">已收录</em>}</span>
                <code className="kb-imp-path">{d.path}</code>
                {d.summary && <span className="kb-imp-sum">{d.summary}</span>}
              </div>
            </label>)}
          </div>
          <div className="kb-edit-foot">
            <span className="kb-hint">已选 {checked.size} 项 · 以「- 名称 → 路径（说明）」格式追加到所选小节</span>
            <button disabled={!checked.size || saving} onClick={runImport}>{saving ? "导入中…" : "导入所选"}</button>
          </div>
        </>}
      </div>
    </div>}
  </section>;
}
