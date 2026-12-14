// agents.tsx — PLAN-AGENTS-WS 阶段 2「智能体工作区」设置分区（nav.ts 增 agents，#/agents 深链直达）。
// 结构：notice 条（目录位置 + 删除=先快照再进回收目录）/ 工作区列表（row-card 对齐 SkillsPanel：名称 + [当前] pill +
// scripts/prompts/skills 计数 + 大小 + [文件][备份][删除]）/ 创建 Modal（name 正则预校验 + description + 初始技能多选
// （GET /skills source ∈ shared/user）+ 成功后「切换过去」走既有 POST /workspaces/select）/ 删除流（uiConfirm(danger)
// → 409 流式会话 → Modal 列 busy 会话 + 输入工作区名逐字确认 → force）/ FileBrowserModal（scripts|prompts tab、
// 文件列表 binary 置灰、textarea 编辑记 hash → 409 冲突展示 current/diff + 重新加载、新建扩展名前端预校验、删除 uiConfirm）。
// 数据通道走 ../api 的 api<T>()（自动 Bearer）；后端端点见 src/routes/agents-ws.ts（阶段 1 已上线）。
// 备份按钮本阶段置灰（后端备份三路由阶段 3 才加，PLAN §1.3）。私有样式 ./agents.css（公共骨架在 style.css）。
import { useEffect, useState } from "react";
import { api } from "../api";
import { uiConfirm } from "../ui";
import "./agents.css";

// ---------- 类型（对齐 src/core/agents-ws.ts AgentWsOverview 与 routes/agents-ws.ts 下发面） ----------
interface WsOverview {
  name: string;
  hasConfig: boolean; // workspace.json 存在；手工 mkdir 的裸目录自标 false（列表 API 补「缺配置」pill）
  description?: string;
  mcpCount: number;
  skillsCount: number;
  scriptsCount: number;
  promptsCount: number;
  totalBytes: number;
  mtime: string;
}
interface FileEntry { name: string; size: number; mtimeMs: number; binary: boolean }
interface SkillLite { name: string; description?: string; source: string }
type FileDir = "scripts" | "prompts";
const FILE_DIRS: FileDir[] = ["scripts", "prompts"];

// name 正则与 POST /agents/workspaces/create（复用 /projects/create）同款——前端预校验拦误操作，后端仍是权威
const NAME_RE = /^[a-zA-Z0-9][\w.-]*$/;
// 文本扩展白名单（与后端 TEXT_EXTS 同款）：新建文件前端先拦一道，后端拒收是兜底
const TEXT_EXTS = [".md", ".txt", ".json", ".yaml", ".yml", ".sh", ".ts", ".js", ".py", ".toml"];
const hasTextExt = (n: string): boolean => {
  const lower = n.toLowerCase();
  return TEXT_EXTS.some((ext) => lower.endsWith(ext) && lower.length > ext.length); // 要求扩展名之外还有主干
};
const bytesHuman = (n: number): string =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

// api() 非 2xx 抛错时保留 status/body（见 ../api.ts）——409 分支取 busy / current / diff 用
type ApiErr = Error & { status?: number; body?: { busy?: string[]; current?: string; diff?: { added: number; removed: number } } };
type OnErr = (m: string, level?: any) => void;

// ---------- 主面板 ----------
export function AgentsWsPanel({ onError }: { onError: OnErr }) {
  const [current, setCurrent] = useState("");
  const [list, setList] = useState<WsOverview[]>([]);
  const [creating, setCreating] = useState(false);
  const [filesWs, setFilesWs] = useState<string | null>(null); // FileBrowserModal 打开中的工作区名
  const [forceTarget, setForceTarget] = useState<{ name: string; busy: string[] } | null>(null); // 删除 409 → 逐字确认

  const refresh = () =>
    api<{ current: string; list: WsOverview[] }>("/agents/workspaces")
      .then((d) => { setCurrent(d.current); setList(d.list ?? []); })
      .catch((e: ApiErr) => onError(e.message));
  useEffect(() => { refresh(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 删除流：uiConfirm(danger) → DELETE（不带 force）→ 409（当前工作区有流式会话）→ 逐字确认 Modal → force
  const del = async (w: WsOverview) => {
    if (!(await uiConfirm(`删除智能体工作区「${w.name}」？将先做独立快照，然后把目录移入回收目录（~/.pi/trash/agents/），可恢复。`, { danger: true }))) return;
    try {
      await api("/agents/workspaces", { name: w.name, confirm: true }, { method: "DELETE" });
      onError(`${w.name} 已移入回收目录（删除前已做快照）`, "info");
      refresh();
    } catch (e: any) {
      if (e.status === 409 && Array.isArray(e.body?.busy)) setForceTarget({ name: w.name, busy: e.body!.busy! });
      else onError(e.message);
    }
  };
  // 逐字确认后的 force 删除（后端仍会先快照再动手）
  const delForce = async (name: string) => {
    try {
      await api("/agents/workspaces", { name, confirm: true, force: true }, { method: "DELETE" });
      setForceTarget(null);
      onError(`${name} 已强制移入回收目录（删除前已做快照，流式会话已打断）`, "info");
      refresh();
    } catch (e: any) { onError(e.message); }
  };

  return <section aria-label="智能体工作区">
    <div className="notice"><span>✦</span><div><b>智能体工作区</b>
      <p title="运行时根目录：pi-workflows/agents/<工作区名>/（workspace.json + scripts/ + prompts/ + skills/）">
        目录位于 pi-workflows/agents/&lt;工作区名&gt;/，目录即工作区；scripts/prompts 可在本页直接编辑。
      </p>
      <p>删除 = 先做独立快照再把目录移入回收目录（不做硬删）；备份与恢复功能阶段 3 上线。</p>
    </div></div>
    <header className="set-head">
      <strong>智能体工作区</strong>
      <span className="set-hint" title="只读只改 agents/ 下的运行时目录；projects/ 项目工作区不在此列（工作流页切换）。改动新会话生效。">目录即工作区；配置改动新会话生效</span>
      <div className="set-head-actions">
        <button onClick={refresh} title="重新拉取工作区概览">刷新</button>
        <button className="primary" onClick={() => setCreating(true)}>+ 新建工作区</button>
      </div>
    </header>
    <div className="list">
      {list.map((w) => <article className="row-card ws-card" key={w.name}>
        <div className="row-body">
          <div className="plug-head">
            <strong title={`pi-workflows/agents/${w.name} · ${w.mtime}`}>{w.name}</strong>
            {w.name === current && <span className="pill ok" title="当前工作区（会话装配以它为准；切换请用工作流页）">当前</span>}
            {!w.hasConfig && <span className="pill warn" title="缺 workspace.json（手工 mkdir 的裸目录）：功能不完整，可删除或补配置">缺配置</span>}
          </div>
          <div className="ws-pills">
            <span className="pill" title="scripts/ 平铺条目数">scripts {w.scriptsCount}</span>
            <span className="pill" title="prompts/ 平铺条目数">prompts {w.promptsCount}</span>
            <span className="pill" title="skills/ 含 SKILL.md 的技能目录数">skills {w.skillsCount}</span>
            <span className="pill" title="目录递归字节（符号链接不跟随）">{bytesHuman(w.totalBytes)}</span>
          </div>
          {w.description && <p className="ws-desc">{w.description}</p>}
        </div>
        <div className="row-actions">
          <button title="scripts/prompts 文件管理" onClick={() => setFilesWs(w.name)} aria-label={`${w.name} 文件`}>文件</button>
          <button disabled title="备份功能阶段 3 上线后可用" aria-label={`${w.name} 备份`}>备份</button>
          <button className="danger-btn" title="先快照再移入回收目录，可恢复" onClick={() => del(w)} aria-label={`${w.name} 删除`}>删除</button>
        </div>
      </article>)}
      {!list.length && <div className="set-empty">
        <i aria-hidden="true">🗂</i>
        <strong>还没有智能体工作区</strong>
        <p>点右上「+ 新建工作区」：生成 workspace.json + scripts/prompts/skills 三件套。</p>
      </div>}
    </div>
    {creating && <CreateModal onClose={() => setCreating(false)} onDone={(msg) => { setCreating(false); onError(msg, "info"); refresh(); }} onError={onError}
      onSwitched={(name) => { setCurrent(name); onError(`已切换当前工作区到 ${name}`, "info"); }} />}
    {filesWs && <FileBrowserModal ws={filesWs} onClose={() => setFilesWs(null)} onError={onError} />}
    {forceTarget && <ForceDeleteModal name={forceTarget.name} busy={forceTarget.busy} onClose={() => setForceTarget(null)} onConfirm={() => delForce(forceTarget.name)} />}
  </section>;
}

// ---------- 创建 Modal：name 正则预校验 + description + 初始技能多选（shared/user 源） ----------
function CreateModal({ onClose, onDone, onError, onSwitched }: {
  onClose: () => void;
  onDone: (msg: string) => void;
  onError: OnErr;
  onSwitched: (name: string) => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [skills, setSkills] = useState<SkillLite[]>([]);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [created, setCreated] = useState<string | null>(null); // 创建成功的工作区名（进入「切换过去/完成」态）
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<SkillLite[]>("/skills").then((xs) => setSkills((xs ?? []).filter((s) => s.source === "shared" || s.source === "user"))).catch(() => {});
  }, []);
  // 正则预校验：不合法就拦住保存键（后端同款正则兜底）
  const nameErr = name && !NAME_RE.test(name) ? "工作区名只能含字母数字 . - _，且以字母或数字开头" : "";
  const create = async () => {
    if (busy || nameErr || !name.trim()) return;
    setBusy(true); setError("");
    try {
      const want = skills.filter((s) => picked[s.name]).map((s) => s.name);
      await api<{ ok: boolean }>("/agents/workspaces/create", {
        name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}),
        ...(want.length ? { skills: want } : {}),
      });
      setCreated(name.trim());
    } catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  };
  // 切换当前工作区：走既有 POST /workspaces/select（创建本身不自动切换）
  const switchTo = async () => {
    if (!created) return;
    try { await api("/workspaces/select", { name: created }); onSwitched(created); onDone(`工作区 ${created} 已创建并设为当前`); }
    catch (e: any) { onError(e.message); onDone(`工作区 ${created} 已创建`); }
  };
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="modal pin-modal" role="dialog" aria-label="新建智能体工作区">
      <div className="modal-head"><strong>新建智能体工作区</strong><button className="modal-x" aria-label="关闭" onClick={onClose}>×</button></div>
      {created ? <>
        <p className="pin-note">工作区 <b>{created}</b> 已创建（pi-workflows/agents/{created}/，未自动切换）。</p>
        <div className="confirm-btns" style={{ marginTop: 10 }}>
          <button className="confirm-cancel" onClick={() => onDone(`工作区 ${created} 已创建`)}>完成</button>
          <button className="confirm-ok" onClick={switchTo}>切换过去</button>
        </div>
      </> : <>
        <div className="set-field">
          <span>工作区名（字母数字 . - _，以字母或数字开头）</span>
          <input aria-label="工作区名称" value={name} placeholder="如 demo-agent" onChange={(e) => setName(e.target.value)} />
          {nameErr && <p className="pin-error" role="alert">{nameErr}</p>}
        </div>
        <div className="set-field">
          <span>描述（可选，写入 workspace.json）</span>
          <textarea aria-label="工作区描述" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>
        <div className="set-field">
          <span>初始技能（可选，从共享/用户级技能符号链接，all-or-nothing）</span>
          <div className="ws-check-row">
            {skills.map((s) => <label key={`${s.source}:${s.name}`}>
              <input type="checkbox" checked={!!picked[s.name]} aria-label={s.name}
                onChange={(e) => setPicked((p) => ({ ...p, [s.name]: e.target.checked }))} />
              {s.name}<span className="ws-skill-src">{s.source === "shared" ? "共享" : "用户级"}</span>
            </label>)}
            {!skills.length && <span className="ws-none">共享/用户级暂无技能</span>}
          </div>
        </div>
        {error && <p className="pin-error" role="alert">{error}</p>}
        <div className="confirm-btns" style={{ marginTop: 10 }}>
          <button className="confirm-cancel" onClick={onClose}>取消</button>
          <button className="confirm-ok" disabled={busy || !!nameErr || !name.trim()} onClick={create}>{busy ? "创建中…" : "创建"}</button>
        </div>
      </>}
    </div>
  </div>;
}

// ---------- 删除 409 逐字确认 Modal：列流式会话 + 输入工作区名逐字匹配才可 force ----------
function ForceDeleteModal({ name, busy, onClose, onConfirm }: {
  name: string; busy: string[]; onClose: () => void; onConfirm: () => void;
}) {
  const [text, setText] = useState("");
  const [working, setWorking] = useState(false);
  const ok = text === name; // 逐字匹配（前后端各拦一道，防误删当前工作区）
  const go = () => { if (!ok || working) return; setWorking(true); onConfirm(); };
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget && !working) onClose(); }}>
    <div className="modal pin-modal" role="dialog" aria-label={`强制删除 ${name}`}>
      <div className="modal-head"><strong>强制删除「{name}」</strong><button className="modal-x" aria-label="关闭" onClick={onClose}>×</button></div>
      <p className="pin-note">当前工作区存在 {busy.length} 个流式会话，强删会打断任务。删除前仍会先做独立快照，再把目录移入回收目录。</p>
      <div className="ws-busy-list">
        {busy.map((k) => <code key={k}>{k}</code>)}
      </div>
      <div className="set-field">
        <span>输入工作区名「{name}」逐字确认</span>
        <input aria-label="输入工作区名以确认" value={text} autoFocus onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") go(); }} />
      </div>
      <div className="confirm-btns" style={{ marginTop: 10 }}>
        <button className="confirm-cancel" onClick={onClose}>取消</button>
        <button className="confirm-ok danger" disabled={!ok || working} onClick={go}>{working ? "删除中…" : "强制删除"}</button>
      </div>
    </div>
  </div>;
}

// ---------- 文件管理 Modal（Modal lock：含编辑态输入，点遮罩不关，防丢输入） ----------
// 编辑语义：打开时记 hash → 保存带 hash；409 冲突展示服务端 current/diff 概要 + 重新加载（绝不静默覆盖）。
// 新建语义：不带 hash（目标已存在后端 400 拒绝，绝不静默覆盖）；扩展名前端预校验（TEXT_EXTS 白名单）。
function FileBrowserModal({ ws, onClose, onError }: { ws: string; onClose: () => void; onError: OnErr }) {
  const [dir, setDir] = useState<FileDir>("scripts");
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState<{ path: string; content: string; hash: string; truncated: boolean; isNew: boolean } | null>(null);
  const [conflict, setConflict] = useState<{ current?: string; diff?: { added: number; removed: number } } | null>(null);
  const [saving, setSaving] = useState(false);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);

  const refreshFiles = (d: FileDir) => {
    setLoading(true);
    api<{ files: FileEntry[] }>(`/agents/files?ws=${encodeURIComponent(ws)}&dir=${d}`)
      .then((r) => setFiles(r.files ?? []))
      .catch((e: ApiErr) => onError(e.message))
      .finally(() => setLoading(false));
  };
  useEffect(() => { refreshFiles(dir); }, [dir]); // eslint-disable-line react-hooks/exhaustive-deps

  const openEdit = (path: string) => {
    setLoading(true);
    api<{ content: string; hash: string; truncated: boolean }>(`/agents/files/read?ws=${encodeURIComponent(ws)}&dir=${dir}&path=${encodeURIComponent(path)}`)
      .then((r) => { setEditing({ path, content: r.content, hash: r.hash, truncated: !!r.truncated, isNew: false }); setConflict(null); })
      .catch((e: ApiErr) => onError(e.message))
      .finally(() => setLoading(false));
  };
  // 保存：编辑带 hash（409 冲突 → 展示 current/diff，不关闭编辑器）；新建不带 hash（后端对已存在目标 400）
  const save = async () => {
    if (!editing || saving) return;
    setSaving(true);
    try {
      const r = await api<{ ok: boolean; hash: string }>("/agents/files", {
        ws, dir, path: editing.path, content: editing.content, ...(editing.isNew ? {} : { hash: editing.hash }),
      }, { method: "PUT" });
      setEditing((ed) => (ed ? { ...ed, hash: r.hash, isNew: false } : ed));
      onError(`${editing.path} 已保存`, "info");
      refreshFiles(dir);
    } catch (e: any) {
      if (e.status === 409) setConflict({ current: e.body?.current, diff: e.body?.diff });
      else onError(e.message);
    } finally { setSaving(false); }
  };
  // 冲突后的重新加载：以服务端现文为准重置编辑器（本页不提供「覆盖」，防丢他人修改）
  const reload = () => { if (editing) openEdit(editing.path); };
  const delFile = async (f: FileEntry) => {
    if (!(await uiConfirm(`删除文件「${dir}/${f.name}」？将移入回收目录（~/.pi/trash/agents/），可恢复。`, { danger: true }))) return;
    try {
      await api("/agents/files", { ws, dir, path: f.name, confirm: true }, { method: "DELETE" });
      onError(`${f.name} 已移入回收目录`, "info");
      refreshFiles(dir);
    } catch (e: any) { onError(e.message); }
  };
  // 新建：扩展名前端预校验（白名单 + 有主干 + 无路径分隔符），后端同款规则兜底
  const newNameErr = (() => {
    const t = newName.trim();
    if (!t) return "";
    if (t.includes("/") || t.includes("\\") || t.includes("..")) return "文件名不能包含路径分隔符或 ..";
    if (!hasTextExt(t)) return `扩展名须在白名单内：${TEXT_EXTS.join(" ")}`;
    return "";
  })();
  const createFile = async () => {
    const t = newName.trim();
    if (!t || newNameErr || creating) return;
    setCreating(true);
    try {
      const r = await api<{ ok: boolean; hash: string }>("/agents/files", { ws, dir, path: t, content: "" }, { method: "PUT" });
      setEditing({ path: t, content: "", hash: r.hash, truncated: false, isNew: false });
      setNewName("");
      onError(`${t} 已创建`, "info");
      refreshFiles(dir);
    } catch (e: any) { onError(e.message); }
    finally { setCreating(false); }
  };

  return <div className="modal-overlay"> {/* lock：编辑输入不因误点遮罩丢失，只走 × / 取消关闭 */}
    <div className="modal pin-modal ws-modal" role="dialog" aria-label={`文件管理 ${ws}`}>
      <div className="modal-head"><strong>文件管理 · {ws}</strong><button className="modal-x" aria-label="关闭" onClick={onClose}>×</button></div>
      {editing ? <>
        <div className="ws-editor">
          <div className="ws-editor-tools">
            <strong title={`${ws}/${dir}/${editing.path}`}>{dir}/{editing.path}</strong>
            {editing.truncated && <span className="ws-truncated">文件过大已截断（256KB 头部），保存会覆盖全文，请线下维护尾部</span>}
            <span className="ws-editor-spacer" />
            <button onClick={() => { setEditing(null); setConflict(null); }}>返回列表</button>
            <button className="primary" disabled={saving} onClick={save}>{saving ? "保存中…" : "保存"}</button>
          </div>
          {conflict && <div className="ws-conflict" role="alert">
            <strong>保存冲突：文件已被其他修改更新（本页不提供覆盖）</strong>
            <p className="ws-diff">差异概要：新增 {conflict.diff?.added ?? 0} 行 / 删除 {conflict.diff?.removed ?? 0} 行</p>
            {typeof conflict.current === "string" && <pre aria-label="服务端当前内容">{conflict.current}</pre>}
            <div className="ws-editor-tools" style={{ marginTop: 8 }}>
              <button onClick={reload} aria-label="重新加载服务端内容">重新加载</button>
              <span className="ws-none">重新加载会以服务端现文覆盖编辑框，再手动合入你的修改</span>
            </div>
          </div>}
          <textarea aria-label="文件内容" value={editing.content} onChange={(e) => setEditing((ed) => (ed ? { ...ed, content: e.target.value } : ed))} />
        </div>
      </> : <>
        <div className="ws-tabs" role="tablist" aria-label="文件目录">
          {FILE_DIRS.map((d) => <button key={d} role="tab" aria-selected={dir === d} className={dir === d ? "on" : ""} onClick={() => setDir(d)}>{d}</button>)}
        </div>
        <div className="ws-file-list">
          {loading && <p className="ws-none">加载中…</p>}
          {!loading && !files.length && <p className="ws-none">目录为空（点下方输入框新建文件）</p>}
          {files.map((f) => <div className={`ws-file-row${f.binary ? " is-binary" : ""}`} key={f.name}>
            <span className="ws-file-name" title={f.name}>{f.name}</span>
            <span className="ws-file-meta">{f.binary ? "二进制/目录" : bytesHuman(f.size)}</span>
            <div className="ws-file-actions">
              <button disabled={f.binary} title={f.binary ? "二进制或不可编辑类型，仅展示" : "读取并编辑（文本）"} onClick={() => openEdit(f.name)}>编辑</button>
              <button className="danger" title="移入回收目录，可恢复" onClick={() => delFile(f)}>删除</button>
            </div>
          </div>)}
        </div>
        <div className="ws-new-row">
          <input aria-label="新建文件名" placeholder={`新建文件（扩展名限 ${TEXT_EXTS.join(" ")}）`} value={newName} onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") createFile(); }} />
          <button className="primary" disabled={!newName.trim() || !!newNameErr || creating} onClick={createFile}>新建</button>
        </div>
        {newNameErr && <p className="pin-error" role="alert">{newNameErr}</p>}
      </>}
    </div>
  </div>;
}
