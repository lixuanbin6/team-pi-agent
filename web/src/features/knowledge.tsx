// v8-P2 自 panels.tsx 拆出：knowledge
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { renderMd } from "./_renderMd";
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
