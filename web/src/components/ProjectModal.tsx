// ProjectModal.tsx — P1-b 新建项目弹层（React 声明式，替代 openProjModal 的 innerHTML 拼接——目录名可携带 HTML，原实现是 XSS 面）
import "./component-inline.css";
import { useEffect, useState } from "react";
import { api } from "../api";
import { Modal } from "./Modal";
import type { AppCtx } from "../state/AppContext";

interface Scan { root: string; parent: string; dirs: { name: string; git: boolean }[] }

export function ProjectModal({ onClose, onError, refresh }: { onClose: () => void; onError: AppCtx["onError"]; refresh: (reset?: boolean) => Promise<unknown> }) {
  const [scan, setScan] = useState<Scan | null>(null);
  const [cur, setCur] = useState("");        // 当前浏览目录；空 = 用 kernel 默认（~/workspace）
  const [lastRoot, setLastRoot] = useState(""); // 最近一次 scan 返回的目录，创建时兜底
  const [name, setName] = useState("");
  const [repoUrl, setRepoUrl] = useState("");
  const [base, setBase] = useState("");

  const load = (dir?: string) => {
    api<Scan>(`/projects/scan${dir ? `?root=${encodeURIComponent(dir)}` : ""}`)
      .then((d) => { setScan(d); setLastRoot(d.root); })
      .catch((e: any) => { onError(e.message); onClose(); });
  };
  useEffect(() => { load(undefined); }, []);

  const create = async () => {
    const dir = cur || lastRoot;
    const finalName = name.trim() || dir.split("/").filter(Boolean).pop() || "project";
    if (!/^[a-zA-Z0-9][\w.-]*$/.test(finalName)) return onError("项目名只能含字母数字 . - _");
    try {
      await api("/projects/create", repoUrl ? { name: finalName, repo: repoUrl, baseBranch: base || undefined } : { name: finalName, path: dir });
      onClose(); await refresh(true);
    } catch (e: any) { onError(e.message); }
  };

  return <Modal title="新建项目" onClose={onClose} lock>
    {!scan ? <p className="scan-loading">加载中…</p> : <>
      <div className="proj-remote">
        <input placeholder="git 远程地址（填了走 repo 托管模式，自动 clone）" value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)}/>
        <input placeholder="基线分支（默认 main）" className="project-base" value={base} onChange={(e) => setBase(e.target.value)}/>
      </div>
      <div className="crumbs">或选本机目录：{scan.parent !== scan.root && <a role="button" onClick={() => { setCur(scan.parent); load(scan.parent); }}>← 上级</a>}<code>{scan.root}</code></div>
      <div className="dir-list">
        {scan.dirs.map((x) => <button key={x.name} className={x.git ? "has-git" : ""} onClick={() => { setCur(`${scan.root}/${x.name}`); load(`${scan.root}/${x.name}`); }}>{x.git ? "⎇" : "▸"} {x.name}{x.git ? <em>git</em> : ""}</button>)}
        {!scan.dirs.length && <p className="empty-dir">空目录</p>}
      </div>
      <div className="modal-foot">
        <input placeholder="项目名（默认取目录名）" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") create(); }}/>
        <button className="primary" onClick={create}>创建</button>
      </div>
    </>}
  </Modal>;
}
