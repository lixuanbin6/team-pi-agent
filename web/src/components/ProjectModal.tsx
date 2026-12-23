// ProjectModal.tsx — P1-b 新建项目弹层（React 声明式，替代 openProjModal 的 innerHTML 拼接——目录名可携带 HTML，原实现是 XSS 面）
// 模式 C 扩展：第三形态「本机模式（经我的 Runner）」——POST /projects/create {name, runnerId, localPath}，
//   云端只登记元数据不 clone 不 mkdir，项目文件留在成员本机；runnerId 从 GET /runners 在线列表下拉。
import "./component-inline.css";
import { useEffect, useState } from "react";
import { api } from "../api";
import { Modal } from "./Modal";
import type { AppCtx } from "../state/AppContext";

interface Scan { root: string; parent: string; dirs: { name: string; git: boolean }[] }
interface RunnerItem { id: string; name: string; online: boolean; capabilities: string[] }
type CreateMode = "server" | "local";

export function ProjectModal({ onClose, onError, refresh }: { onClose: () => void; onError: AppCtx["onError"]; refresh: (reset?: boolean) => Promise<unknown> }) {
  const [scan, setScan] = useState<Scan | null>(null);
  const [cur, setCur] = useState("");        // 当前浏览目录；空 = 用 kernel 默认（~/workspace）
  const [lastRoot, setLastRoot] = useState(""); // 最近一次 scan 返回的目录，创建时兜底
  const [name, setName] = useState("");
  const [repoUrl, setRepoUrl] = useState("");
  const [base, setBase] = useState("");
  const [mode, setMode] = useState<CreateMode>("server");
  const [runners, setRunners] = useState<RunnerItem[]>([]); // 仅在线 runner
  const [runnerId, setRunnerId] = useState("");
  const [localPath, setLocalPath] = useState("");
  // 本机目录浏览（经 runner ls 中转）：browse 状态 = {path, entries}
  const [browse, setBrowse] = useState<{ path: string; entries: { dir: boolean; name: string }[] } | null>(null);
  const [browsing, setBrowsing] = useState(false);

  const browseLocal = (dir?: string) => {
    setBrowsing(true);
    // P-2 纯粹化：Pi Desk 环境（window.desk 注入）→ contextBridge 本机直读（客户端能力，非本地伪装服务）；
    // 纯浏览器 → 经中心 /projects/browse 中转成员 runner（两端各自的实现路径）。
    const desk = (window as unknown as { desk?: { browseLocal?: (d?: string) => Promise<{ ok: boolean; path?: string; entries?: { dir: boolean; name: string }[]; error?: string }> } }).desk;
    if (desk?.browseLocal) {
      desk.browseLocal(dir).then((d) => {
        if (d.ok && d.entries) setBrowse({ path: d.path ?? "~", entries: d.entries });
        else onError(d.error ?? "目录不可读");
        setBrowsing(false);
      });
      return;
    }
    if (!runnerId) { onError("先选一个在线 Runner"); setBrowsing(false); return; }
    api<{ path: string; entries: { dir: boolean; name: string }[] }>("/projects/browse", { runnerId, path: dir })
      .then((d) => { setBrowse({ path: d.path, entries: d.entries }); setBrowsing(false); })
      .catch((e: any) => { onError(e.message); setBrowsing(false); });
  };

  const load = (dir?: string) => {
    api<Scan>(`/projects/scan${dir ? `?root=${encodeURIComponent(dir)}` : ""}`)
      .then((d) => { setScan(d); setLastRoot(d.root); })
      .catch((e: any) => { onError(e.message); onClose(); });
  };
  useEffect(() => { load(undefined); }, []);

  const loadRunners = () => {
    api<{ list: RunnerItem[] }>("/runners")
      .then((d) => {
        const online = d.list.filter((r) => r.online);
        setRunners(online);
        setRunnerId((prev) => prev || online[0]?.id || "");
      })
      .catch(() => { /* 拉取失败：下拉为空 + 提交前校验兜底提示 */ });
  };

  const switchMode = (m: CreateMode) => {
    setMode(m);
    if (m === "local" && !runners.length) loadRunners();
  };

  const create = async () => {
    const dir = cur || lastRoot;
    const finalName = name.trim() || (mode === "server" ? dir.split("/").filter(Boolean).pop() || "project" : "");
    if (!/^[a-zA-Z0-9][\w.-]*$/.test(finalName)) return onError("项目名只能含字母数字 . - _");
    try {
      if (mode === "local") {
        // 本机模式：云端只登记，文件留在本机
        if (!runnerId) return onError("请选择在线的 Runner（先在本机启动代理）");
        // D-4 本地优先：Pi Desk 场景（同源本地 server 存在）→ 本地直接建目录（1ms，无确认卡），
        // 再登记中心（skipLocalCreate——目录已就绪，不再下发 mkdir 弹卡打断）。
        let localReady = false;
        try {
          const desk = (window as unknown as { desk?: { createProjectDir?: (i: { name: string; localPath?: string }) => Promise<{ ok: boolean; dir?: string; error?: string }> } }).desk;
          if (desk?.createProjectDir) {
            const r = await desk.createProjectDir({ name: finalName, localPath: localPath.trim() || undefined });
            localReady = r.ok;
          }
        } catch { /* 纯浏览器环境 → 本地建目录跳过（中心纯账本登记） */ }
        const d = await api<{ ok: boolean; note: string; localCreate?: { ok: boolean; error?: string } }>("/projects/create", {
          name: finalName,
          runnerId,
          skipLocalCreate: localReady || undefined,
          ...(localPath.trim() ? { localPath: localPath.trim() } : {}),
        });
        onError(localReady
          ? `项目已登记：目录已建好（${localPath.trim() || "~/pi-projects/" + finalName}）`
          : d.localCreate?.ok === false
            ? `项目已登记，但本机工作区创建未完成：${d.localCreate.error ?? "未知原因"}——可在本机手动创建目录后使用`
            : "项目已登记，文件由你的本机代理管理", "info");
        onClose(); await refresh(true);
        return;
      }
      await api("/projects/create", repoUrl ? { name: finalName, repo: repoUrl, baseBranch: base || undefined } : { name: finalName, path: dir });
      onClose(); await refresh(true);
    } catch (e: any) { onError(e.message); }
  };

  return <Modal title="新建项目" onClose={onClose} lock>
    <div className="proj-mode-tabs">
      <button className={mode === "server" ? "on" : ""} onClick={() => switchMode("server")}>服务器模式</button>
      <button className={mode === "local" ? "on" : ""} onClick={() => switchMode("local")}>本机模式（经我的 Runner）</button>
    </div>
    {mode === "local" ? <>
      <div className="proj-local">
        <select value={runnerId} onChange={(e) => { setRunnerId(e.target.value); setBrowse(null); }}>
          {!runners.length && <option value="">（无在线 Runner——先在本机启动代理）</option>}
          {runners.map((r) => <option key={r.id} value={r.id}>{r.name}（{r.capabilities.length} 项能力）</option>)}
        </select>
        <div className="proj-browse-bar">
          <input placeholder="本机目录（留空 = 本机 ~/pi-projects/<项目名>）" value={localPath} onChange={(e) => setLocalPath(e.target.value)}/>
          <button className="proj-browse-btn" title="浏览本机目录（经你的 Runner 只读列举）" onClick={() => browseLocal(browse?.path)} disabled={browsing || !runnerId}>{browsing ? "…" : "浏览"}</button>
        </div>
        {browse && <>
          <div className="crumbs"><a role="button" onClick={() => browseLocal(browse.path.replace(/\/[^/]+$/, "") || "~")}>← 上级</a><code>{browse.path}</code></div>
          <div className="dir-list">
            {browse.entries.filter((e) => e.dir && !e.name.startsWith(".")).map((e) => <button key={e.name} onClick={() => { const next = `${browse.path.replace(/\/$/, "")}/${e.name}`; setLocalPath(next); browseLocal(next); }}>▸ {e.name}</button>)}
            {!browse.entries.some((e) => e.dir && !e.name.startsWith(".")) && <p className="empty-dir">无子目录（可直接用当前路径）</p>}
          </div>
        </>}
        <p className="proj-local-hint">云端只登记项目元数据，文件留在本机；执行时工具调用将路由到该 Runner，本机确认卡照常弹出。</p>
      </div>
      <div className="modal-foot">
        <input placeholder="项目名" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") create(); }}/>
        <button className="primary" onClick={create}>登记项目</button>
      </div>
    </> : !scan ? <p className="scan-loading">加载中…</p> : <>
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
