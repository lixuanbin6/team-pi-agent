// WorktreeModal.tsx — P1-b 工作树目录选择弹层（React 声明式，替代 Board wtModal 的 innerHTML 拼接；选中即回调 apply）
import "./component-inline.css";
import { useEffect, useState } from "react";
import { api } from "../api";
import { Modal } from "./Modal";

interface Scan { root: string; parent: string; dirs: { name: string; git: boolean }[] }

export function WorktreeModal({ title, apply, onClose, onError }: { title: string; apply: (path: string) => void; onClose: () => void; onError: (m: string) => void }) {
  const [scan, setScan] = useState<Scan | null>(null);
  const [cur, setCur] = useState("");

  const load = (dir?: string) => {
    api<Scan>(`/projects/scan${dir ? `?root=${encodeURIComponent(dir)}` : ""}`)
      .then(setScan)
      .catch((e: any) => { onError(e.message); onClose(); });
  };
  useEffect(() => { load(undefined); }, []);

  return <Modal title={title} onClose={onClose}>
    {!scan ? <p className="scan-loading">加载中…</p> : <>
      <div className="crumbs">{scan.parent !== scan.root && <a role="button" onClick={() => { setCur(scan.parent); load(scan.parent); }}>← 上级</a>}<code>{scan.root}</code></div>
      <div className="dir-list">
        {scan.dirs.map((x) => <button key={x.name} className={x.git ? "has-git" : ""} onClick={() => { setCur(`${scan.root}/${x.name}`); }}>{x.git ? "⎇" : "▸"} {x.name}{x.git ? <em>git</em> : ""}</button>)}
        {!scan.dirs.length && <p className="empty-dir">空目录</p>}
      </div>
      <div className="modal-foot"><button className="primary" onClick={() => { if (cur) { apply(cur); onClose(); } }}>选定 {cur ? cur.split("/").filter(Boolean).pop() : "当前目录"}</button></div>
    </>}
  </Modal>;
}
