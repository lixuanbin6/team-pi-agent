// mcp.tsx — GOVERNANCE G7「插件与连接器」：插件区（安装确认卡/授权角色编辑/升级检测/卸载）+ MCP 连接器表单化
// （新增/编辑/删除/启停/测试连接/工具预览 Modal，终结手编 workspace.json）。
// 页壳拆二：PluginsPanel（插件独立菜单，#/plugins 直达）/ McpPanel（只留连接器，#/mcp 老书签不 404）——
// 两个面板各自持有 reloadTick（pi:refresh 监听）与 notice，helper（compatShort 等）按需独立使用不合并。
// 后端：POST /plugins/install|authorize|uninstall|upgrade|check-updates|promote、GET /plugins（带 loadErrors/compat/scope）、
//       GET|POST|DELETE /mcp/servers、GET /mcp/servers/:name/tools、POST /mcp/toggle|test|reload。
// 升级提醒双通道：本页手动检查 + SSE type:notice（App 全局 toast）。
// PC-2：加载失败标红（连败 3 次自动停用提示）/ 兼容结论（peerDependencies×SDK）/ 安装作用域（默认全部工作区+推广）/
//       敏感工具授权后默认逐次确认。私有样式见 ./mcp.css（公共骨架在 style.css）。
import { useEffect, useState } from "react";
import { api } from "../api";
import { uiConfirm } from "../ui";
import "./mcp.css";

// ---------- 类型（对齐 src/core/plugins.ts PluginManifestEntry + routes/plugins.ts 下发面） ----------
export interface PluginCompat { status: "compat" | "unverified" | "incompatible"; detail: string }
export interface PluginLoadError { name: string; message: string; at: string; count: number; autoDisabled: boolean }
export interface PluginEntry {
  name: string; source: string; channel: "npm" | "git" | "path"; version?: string;
  entry: string; tools: string[]; grantedRoles: string[]; enabled: boolean;
  sensitiveTools?: string[]; // 敏感面命中的工具（授权时后端默认带 {name,ask:true}）
  effectiveRoles: string[]; // roles.json 白名单实时扫描（真源），grantedRoles 是授权动作记录
  connector: string; // plugin:<name>（workspace.json mcp[] 登记，启停走 /mcp/toggle）
  scope?: "all" | "workspace"; // 安装作用域（PC-2 #3）：workspace 时提供「推广到全部工作区」动作
  compat?: PluginCompat; // peerDependencies × 内核 SDK 版本比对（安装/升级/查新时刷新）
  loadError?: PluginLoadError; // 最近一次加载错误（装配侧汇总；连败 3 次自动停用）
}
export interface PluginUpdateInfo { name: string; installed?: string; latest?: string; updateAvailable: boolean }
export interface McpServer {
  name: string; path: string; testUrl?: string; enabled: boolean;
  env?: string; envValues?: Record<string, string>; masked?: boolean; // envValues 值=***尾4 脱敏回显
}

// ---------- 插件区 ----------
// 兼容结论一行式：detail 里的 `pkg@range` 压成「短包名 + 范围」（>=→≥）；内核版本与原始范围留在 title（PC-2 视觉紧凑化）
function compatShort(c: PluginCompat): string {
  const mark = c.status === "compat" ? "✓ 兼容" : c.status === "incompatible" ? "✕ 不适配" : "? 未验证";
  const pairs = [...c.detail.matchAll(/([\w.@/-]+)@((?:(?:\^|~|>=|<=|>|<|=)?[\dv]|\*)[^\s；;，]*)/g)].map((m) => {
    const name = m[1].includes("/") ? m[1].slice(m[1].lastIndexOf("/") + 1) : m[1];
    return `${name} ${m[2].replace(/^>=/, "≥").replace(/^<=/, "≤")}`;
  });
  return pairs.length ? `${mark}（${pairs.join(" · ")}）` : mark;
}

function PluginsSection({ onError, reloadTick }: { onError: (m: string, level?: any) => void; reloadTick: number }) {
  const [plugins, setPlugins] = useState<PluginEntry[]>([]);
  const [connectorEnabled, setConnectorEnabled] = useState<Record<string, boolean>>({}); // plugin:<name> → workspace.json 登记态
  const [roles, setRoles] = useState<string[]>([]);
  const [installOpen, setInstallOpen] = useState(false);
  const [authTarget, setAuthTarget] = useState<PluginEntry | null>(null);
  const [updates, setUpdates] = useState<PluginUpdateInfo[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState<Record<string, true>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loadErrors, setLoadErrors] = useState<Record<string, PluginLoadError>>({}); // PC-2 #1：装配侧收集的加载错误

  const promote = async (p: PluginEntry) => {
    if (busy[p.name]) return;
    setBusy((b) => ({ ...b, [p.name]: true }));
    try { const r = await api<{ ok: boolean; updated: number }>("/plugins/promote", { name: p.name }); onError(`${p.name} 已推广到全部工作区（更新 ${r.updated ?? 0} 个 workspace.json，新会话生效）`, "info"); refresh(); }
    catch (e: any) { onError(e.message); }
    finally { setBusy((b) => { const { [p.name]: _drop, ...rest } = b; return rest; }); }
  };
  // 连败自动停用后的恢复入口（POST /plugins/enable：manifest + 工作区连接器一并翻回）
  const reenable = async (p: PluginEntry) => {
    if (busy[p.name]) return;
    setBusy((b) => ({ ...b, [p.name]: true }));
    try { await api("/plugins/enable", { name: p.name }); onError(`${p.name} 已重新启用（新会话生效；若根因未修仍会再次自动停用）`, "info"); refresh(); }
    catch (e: any) { onError(e.message); }
    finally { setBusy((b) => { const { [p.name]: _drop, ...rest } = b; return rest; }); }
  };

  const refresh = () => {
    api<{ plugins: PluginEntry[]; loadErrors?: Record<string, PluginLoadError> }>("/plugins").then((d) => { setPlugins(d.plugins ?? []); setLoadErrors(d.loadErrors ?? {}); }).catch((e) => onError(e.message));
    api<Record<string, unknown>[]>("/mcp").then((list) => {
      const map: Record<string, boolean> = {};
      for (const x of list) if (typeof x.name === "string") map[x.name] = Boolean(x.enabled);
      setConnectorEnabled(map);
    }).catch(() => {});
    api<Record<string, unknown>>("/roles").then((r) => setRoles(Object.keys(r))).catch(() => {});
  };
  useEffect(() => { refresh(); }, [reloadTick]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleConnector = async (p: PluginEntry) => {
    const cur = connectorEnabled[p.connector] ?? p.enabled;
    if (busy[p.name]) return;
    setBusy((b) => ({ ...b, [p.name]: true }));
    setConnectorEnabled((m) => ({ ...m, [p.connector]: !cur })); // 乐观更新，失败回滚
    try {
      await api("/mcp/toggle", { name: p.connector, enabled: !cur });
      onError(`${p.name} 已${!cur ? "启用" : "停用"}（新会话生效）`, "info");
      refresh();
    } catch (e: any) { setConnectorEnabled((m) => ({ ...m, [p.connector]: cur })); onError(`${p.name} 切换失败：${e.message}（已回滚）`); }
    finally { setBusy((b) => { const { [p.name]: _drop, ...rest } = b; return rest; }); }
  };

  const uninstall = async (p: PluginEntry) => {
    if (!(await uiConfirm(`卸载插件 ${p.name}？（动态区文件/manifest/授权记录一并移除，受影响角色会话标脏重建）`, { danger: true }))) return;
    try { await api("/plugins/uninstall", { name: p.name, confirm: true }); onError(`${p.name} 已卸载`, "info"); refresh(); }
    catch (e: any) { onError(e.message); }
  };
  const upgrade = async (name: string) => {
    if (busy[name]) return;
    setBusy((b) => ({ ...b, [name]: true }));
    try { const r = await api<{ plugin: { version?: string }; rebuilt: number }>("/plugins/upgrade", { name }); onError(`${name} 已升级到 v${r.plugin?.version ?? "?"}（标脏重建 ${r.rebuilt ?? 0} 个角色会话）`, "info"); refresh(); }
    catch (e: any) { onError(e.message); }
    finally { setBusy((b) => { const { [name]: _drop, ...rest } = b; return rest; }); }
  };
  const checkUpdates = async () => {
    setChecking(true);
    try { const r = await api<{ updates: PluginUpdateInfo[] }>("/plugins/check-updates", {}); setUpdates(r.updates ?? []); }
    catch (e: any) { onError(e.message); }
    finally { setChecking(false); }
  };

  return <section aria-label="插件">
    <header className="set-head">
      <strong>插件</strong>
      <span className="set-hint" title="供应链闸门：包名校验 / --ignore-scripts / 安装确认卡预览工具与敏感面 / 默认不授权任何角色">装了就用；新装插件默认对模型不可见，授权后才可用</span>
      <div className="set-head-actions">
        <button className="primary" onClick={() => setInstallOpen(true)}>+ 安装插件</button>
      </div>
    </header>
    <div className="set-toolbar">
      <button onClick={checkUpdates} disabled={checking} title="只检测新版本，提醒不自动升级">{checking ? "检查中…" : "检查更新"}</button>
      <button onClick={refresh} title="重新拉取插件与连接器状态">刷新</button>
    </div>
    {updates && <div className="row-card" style={{ marginBottom: 12, display: "block" }}>
      <strong style={{ fontSize: 13 }}>升级检测结果（只提醒不自动升）</strong>
      {updates.map((u) => <div className="upd-row" key={u.name}>
        <code>{u.name}</code>
        {u.updateAvailable
          ? <span className="upd-avail">v{u.installed ?? "-"} → v{u.latest ?? "?"} 可升级</span>
          : <span className="upd-ok">v{u.installed ?? "-"} 已最新</span>}
        {u.updateAvailable && <button disabled={busy[u.name]} onClick={() => upgrade(u.name)}>{busy[u.name] ? "升级中…" : "升级"}</button>}
      </div>)}
      {!updates.length && <p className="plug-note">没有动态区插件。</p>}
    </div>}
    <div className="list">
      {plugins.map((p) => {
        const on = connectorEnabled[p.connector] ?? p.enabled;
        return <article className="row-card plug-card" key={p.name}>
          <button className={on ? "switch on" : "switch"} disabled={!!busy[p.name]} onClick={() => toggleConnector(p)} aria-label={`${p.name} 启用开关`}><i/></button>
          <div className="row-body">
            <div className="plug-head">
              <strong>{p.name}</strong>
              {p.version && <span className="pill">v{p.version}</span>}
              <span className="pill">{p.channel}</span>
              {p.compat && <span className={`pill ${p.compat.status === "compat" ? "compat-ok ok" : p.compat.status === "incompatible" ? "compat-bad warn" : "warn"}`} title={p.compat.detail}>{
                p.compat.status === "compat" ? "兼容" : p.compat.status === "incompatible" ? "不适配" : "未验证"}</span>}
              {p.scope === "workspace" && <span className="pill warn" title="仅登记在当前工作区；跨区工单看不到它的工具">仅当前工作区</span>}
              <span className={on ? "pill ok" : "pill warn"}>{on ? "已启用" : "已停用"}</span>
            </div>
            <code className="plug-src">{p.source}</code>
            {p.loadError && <div className="plug-loaderr" role="alert">
              <strong>加载失败（{p.loadError.count} 次，最近 {String(p.loadError.at ?? "").slice(0, 16).replace("T", " ")}）</strong>
              <code>{p.loadError.message}</code>
              {p.loadError.autoDisabled && <span className="plug-loaddis">连续 3 次加载失败，已自动停用——修复后重新启用或升级该插件。
                <button className="link-danger" disabled={!!busy[p.name]} onClick={() => reenable(p)}>重新启用</button></span>}
            </div>}
            {p.compat && <p className="plug-compat-detail" title={p.compat.detail}>{compatShort(p.compat)}</p>}
            {/* 授权三态：生效 tags > 显式授权单一 pill > 未授权灰标；无工具插件标注授权无实际作用 */}
            <div className="plug-roles">
              {(p.effectiveRoles ?? []).length > 0
                ? p.effectiveRoles.map((r) => <span className="plug-role-tag" key={r} title="roles.json 白名单实时扫描">{r}</span>)
                : (p.grantedRoles ?? []).length > 0
                  ? <span className="pill" title="授权动作记录（manifest.grantedRoles）；生效以 roles.json 扫描为准，新会话同步">已授权（显式）：{p.grantedRoles.join("、")}</span>
                  : <span className="plug-role-tag none" title="新工具默认不授权任何角色——授权后模型才可见">未授权任何角色</span>}
              {(p.tools?.length ?? 0) === 0 && <span className="plug-role-tag ui-only" title="插件未声明任何工具：授权角色无实际作用（无工具可进白名单）">界面型插件（无工具）</span>}
            </div>
            <button className="ws-add" style={{ marginTop: 6 }} aria-expanded={!!expanded[p.name]} onClick={() => setExpanded((e) => ({ ...e, [p.name]: !e[p.name] }))}>
              {expanded[p.name] ? "收起工具清单" : `工具清单（${p.tools?.length ?? 0}）`}
            </button>
            {expanded[p.name] && <ul className="plug-tools">{(p.tools ?? []).map((t) => <li key={t}><code>{t}</code>{(p.sensitiveTools ?? []).includes(t) && <span className="plug-tool-ask" title="敏感面命中：授权后默认逐次确认（{name,ask:true}）">调用需确认</span>}</li>)}</ul>}
            {/* 行内动作横排卡片底部（.plink 幽灵风格），替代原竖排全宽大按钮；卸载保持 danger + uiConfirm */}
            <div className="plug-actions">
              {p.scope !== "all" && <button className="plink" disabled={!!busy[p.name]} title="把该插件登记复制到全部已有工作区（跨区工单可用）" onClick={() => promote(p)}>推广到全部工作区</button>}
              {!p.enabled && <button className="plink" disabled={!!busy[p.name]} title="manifest 已停用：翻回启用并同步工作区登记" onClick={() => reenable(p)}>重新启用</button>}
              <button className="plink" title="勾选角色后插件工具才对该角色可见（roles.json）" onClick={() => setAuthTarget(p)}>授权角色</button>
              <button className="plink" onClick={() => upgrade(p.name)} disabled={!!busy[p.name]}>{busy[p.name] ? "升级中…" : "升级"}</button>
              <button className="plink danger" onClick={() => uninstall(p)}>卸载</button>
            </div>
          </div>
        </article>;
      })}
      {!plugins.length && <div className="set-empty">
        <i aria-hidden="true">🧩</i>
        <strong>还没有插件</strong>
        <p>点右上「+ 安装插件」，支持 npm 包、git 仓库或本地目录。</p>
      </div>}
    </div>
    {installOpen && <InstallPluginModal roles={roles} onClose={() => setInstallOpen(false)} onDone={() => { setInstallOpen(false); refresh(); }} onError={onError} />}
    {authTarget && <AuthorizeModal plugin={authTarget} roles={roles} onClose={() => setAuthTarget(null)} onDone={() => { setAuthTarget(null); refresh(); }} onError={onError} />}
  </section>;
}

/** 安装对话框：source+scope → POST /plugins/install（后端闸门+扫描+兼容比对）→ 确认卡预览工具/敏感面/兼容结论 → 授权角色（可跳过；敏感工具后端默认带 ask:true） */
function InstallPluginModal({ roles, onClose, onDone, onError }: { roles: string[]; onClose: () => void; onDone: () => void; onError: (m: string, level?: any) => void }) {
  const [source, setSource] = useState("");
  const [scope, setScope] = useState<"all" | "workspace">("all"); // PC-2 #3：默认全部工作区（与卸载对称）
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [installed, setInstalled] = useState<PluginEntry & { scanned?: boolean } | null>(null);
  const [note, setNote] = useState("");
  const [sensitive, setSensitive] = useState<string[]>([]);
  const [sensitiveTools, setSensitiveTools] = useState<string[]>([]);
  const [compat, setCompat] = useState<PluginCompat | null>(null);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [authBusy, setAuthBusy] = useState(false);

  const install = async () => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const r = await api<{ ok: boolean; plugin: PluginEntry; sensitive: string[]; sensitiveTools?: string[]; scanned: boolean; note: string }>("/plugins/install", { source: source.trim(), scope });
      setInstalled({ ...r.plugin, scanned: r.scanned }); setSensitive(r.sensitive ?? []); setSensitiveTools(r.sensitiveTools ?? []); setNote(r.note ?? ""); setCompat(r.plugin.compat ?? null);
      const pre: Record<string, boolean> = {};
      for (const r2 of r.plugin.effectiveRoles ?? []) pre[r2] = true;
      setPicked(pre);
    } catch (e: any) { setError(String(e?.message ?? e)); }
    finally { setBusy(false); }
  };
  const authorize = async () => {
    if (!installed || authBusy) return;
    setAuthBusy(true);
    try {
      const r = await api<{ rebuilt: string[] }>("/plugins/authorize", { name: installed.name, roles: Object.keys(picked).filter((k) => picked[k]) });
      onError(`授权完成：${installed.name}${r.rebuilt?.length ? `（标脏重建 ${r.rebuilt.length} 个角色会话）` : ""}`, "info");
      onDone();
    } catch (e: any) { setError(String(e?.message ?? e)); }
    finally { setAuthBusy(false); }
  };

  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget && !installed) onClose(); }}>
    <div className="modal pin-modal" role="dialog" aria-label="安装插件">
      <div className="modal-head"><strong title="供应链闸门：包名校验 / --ignore-scripts / 工具与敏感面扫描 / peerDependencies 兼容比对">安装插件</strong><button className="modal-x" aria-label="关闭" onClick={onClose}>×</button></div>
      {!installed ? <>
        <label className="set-field">
          <span>插件来源</span>
          <input className="pin-describe" style={{ minHeight: 0 }} aria-label="插件来源" title="npm:pkg@ver | git:url | path:本地目录；裸 npm spec 亦可" placeholder="如 npm:@team/pi-plugin-jira@1.2.0 或 git:https://github.com/team/pi-plugin.git"
            value={source} onChange={(e) => setSource(e.target.value)} />
        </label>
        <div className="plug-scope-row" role="radiogroup" aria-label="安装作用域">
          <span style={{ fontSize: 12, color: "var(--text-3)" }}>登记作用域</span>
          <label><input type="radio" name="plug-scope" checked={scope === "all"} onChange={() => setScope("all")} />全部工作区（跨区工单可用）</label>
          <label><input type="radio" name="plug-scope" checked={scope === "workspace"} onChange={() => setScope("workspace")} />仅当前工作区</label>
        </div>
        {error && <p className="pin-error" role="alert">{error}</p>}
        <div className="confirm-btns" style={{ marginTop: 10 }}>
          <button className="confirm-cancel" onClick={onClose}>取消</button>
          <button className="confirm-ok" disabled={busy || !source.trim()} onClick={install}>{busy ? "安装中…" : "安装并预览"}</button>
        </div>
      </> : <>
        <div className="plug-head" style={{ margin: "4px 0 6px" }}>
          <strong>{installed.name}</strong>
          {installed.version && <span className="pill">v{installed.version}</span>}
          <span className="pill">{installed.channel}</span>
          <span className="pill">{installed.scanned ? "已扫描" : "未扫描"}</span>
          {compat && <span className={`pill ${compat.status === "compat" ? "compat-ok ok" : compat.status === "incompatible" ? "compat-bad warn" : "warn"}`} title={compat.detail}>{
            compat.status === "compat" ? "兼容" : compat.status === "incompatible" ? "不适配（仍已安装，请确认再授权）" : "未验证"}</span>}
        </div>
        {compat && <p className="plug-compat-detail" title={compat.detail}>兼容比对：{compatShort(compat)}</p>}
        <code className="plug-src">{installed.source} → {installed.entry}</code>
        <div className="plug-section-title" style={{ margin: "10px 0 4px" }}>声明工具清单（{installed.tools?.length ?? 0}）</div>
        <ul className="plug-tools" style={{ columns: 2 }}>{(installed.tools ?? []).map((t) => <li key={t}><code>{t}</code>{sensitiveTools.includes(t) && <span className="plug-tool-ask" title="敏感面命中：授权后默认逐次确认（{name,ask:true}）">调用需确认</span>}</li>)}</ul>
        {(sensitive.length > 0) && <div className="plug-sens"><strong>敏感权限面（供应链风险预览）</strong><ul className="plug-sens">{sensitive.map((s) => <li key={s}>{s}</li>)}</ul></div>}
        {note && <p className="plug-note">{note}</p>}
        <div className="plug-section-title" style={{ margin: "10px 0 4px" }}>授权角色（默认不授权任何角色——勾选后模型才可见这些工具{sensitiveTools.length ? "；敏感工具授权后默认逐次确认" : ""}）</div>
        <div className="plug-check-row">
          {roles.map((r) => <label key={r}><input type="checkbox" checked={!!picked[r]} onChange={(e) => setPicked((p) => ({ ...p, [r]: e.target.checked }))} />{r}{(installed.effectiveRoles ?? []).includes(r) ? " ✓" : ""}</label>)}
          {!roles.length && <span style={{ fontSize: 12, color: "var(--text-4)" }}>角色清单不可用（可稍后在插件行「授权角色」补）</span>}
        </div>
        {error && <p className="pin-error" role="alert">{error}</p>}
        <div className="confirm-btns" style={{ marginTop: 10 }}>
          <button className="confirm-cancel" onClick={onDone}>跳过授权，稍后再说</button>
          <button className="confirm-ok" disabled={authBusy} onClick={authorize}>{authBusy ? "授权中…" : "按勾选授权并完成"}</button>
        </div>
      </>}
    </div>
  </div>;
}

/** 授权角色编辑器：effectiveRoles 预勾（真源）+ grantedRoles 记录；保存 → /plugins/authorize（标脏重建受影响角色会话） */
function AuthorizeModal({ plugin, roles, onClose, onDone, onError }: { plugin: PluginEntry; roles: string[]; onClose: () => void; onDone: () => void; onError: (m: string, level?: any) => void }) {
  const [picked, setPicked] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const r of plugin.effectiveRoles ?? []) init[r] = true;
    return init;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    setBusy(true); setError("");
    try {
      const r = await api<{ rebuilt: string[] }>("/plugins/authorize", { name: plugin.name, roles: Object.keys(picked).filter((k) => picked[k]) });
      onError(`${plugin.name} 授权已更新${r.rebuilt?.length ? `（标脏重建 ${r.rebuilt.length} 个角色会话）` : ""}`, "info");
      onDone();
    } catch (e: any) { setError(String(e?.message ?? e)); }
    finally { setBusy(false); }
  };
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="modal" role="dialog" aria-label={`授权角色 ${plugin.name}`} style={{ maxWidth: 480, width: "min(92vw,480px)" }}>
      <div className="modal-head" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
        <strong>授权角色 · {plugin.name}</strong>
        <button className="modal-x" aria-label="关闭" onClick={onClose}>×</button>
      </div>
      <p style={{ fontSize: 12, color: "var(--text-3)", margin: "0 0 8px" }}>权限进代码：插件工具默认对模型不可见，勾选角色后合入该角色 tools 白名单（新会话生效，活跃会话标脏重建）。</p>
      <div className="plug-check-row">
        {roles.map((r) => <label key={r}><input type="checkbox" checked={!!picked[r]} onChange={(e) => setPicked((p) => ({ ...p, [r]: e.target.checked }))} />{r}{(plugin.effectiveRoles ?? []).includes(r) ? " ✓" : ""}</label>)}
        {!roles.length && <span style={{ fontSize: 12, color: "var(--text-4)" }}>角色清单不可用</span>}
      </div>
      {error && <p className="pin-error" role="alert">{error}</p>}
      <div className="confirm-btns" style={{ marginTop: 10 }}>
        <button className="confirm-cancel" onClick={onClose}>取消</button>
        <button className="confirm-ok" disabled={busy} onClick={save}>{busy ? "保存中…" : "保存授权"}</button>
      </div>
    </div>
  </div>;
}

// ---------- 连接器区（MCP 表单化） ----------
type McpForm = { mode: "add" | "edit"; name: string; path: string; testUrl: string; enabled: boolean; env: string; envValues: { k: string; v: string }[] };

function ConnectorsSection({ onError, reloadTick }: { onError: (m: string, level?: any) => void; reloadTick: number }) {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [envReady, setEnvReady] = useState<Record<string, boolean>>({});
  const [envName, setEnvName] = useState<Record<string, string>>({});
  const [form, setForm] = useState<McpForm | null>(null);
  const [status, setStatus] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState<Record<string, true>>({});
  const [toolsView, setToolsView] = useState<{ name: string; ok: boolean; message: string; tools?: { name: string; description?: string }[] } | null>(null);
  const [toolsLoading, setToolsLoading] = useState("");

  const refresh = () => {
    api<{ servers: McpServer[] }>("/mcp/servers").then((d) => setServers(d.servers ?? [])).catch((e) => onError(e.message));
    api<Record<string, unknown>[]>("/mcp").then((list) => {
      const ready: Record<string, boolean> = {}; const names: Record<string, string> = {};
      for (const x of list) if (typeof x.name === "string") { ready[x.name] = Boolean(x.envReady); names[x.name] = String(x.env ?? ""); }
      setEnvReady(ready); setEnvName(names);
    }).catch(() => {});
  };
  useEffect(() => { refresh(); }, [reloadTick]); // eslint-disable-line react-hooks/exhaustive-deps

  const openAdd = () => setForm({ mode: "add", name: "", path: "", testUrl: "", enabled: true, env: "", envValues: [] });
  const openEdit = (s: McpServer) => setForm({
    mode: "edit", name: s.name, path: s.path ?? "", testUrl: s.testUrl ?? "", enabled: s.enabled,
    env: s.env ?? "", envValues: Object.entries(s.envValues ?? {}).map(([k, v]) => ({ k, v })), // masked 值原样回传=不改
  });
  const save = async () => {
    if (!form || saving) return;
    setSaving(true);
    try {
      const envValues = Object.fromEntries(form.envValues.filter((x) => x.k.trim()).map((x) => [x.k.trim(), x.v]));
      await api("/mcp/servers", {
        name: form.name.trim(), ...(form.path.trim() ? { path: form.path.trim() } : {}), ...(form.testUrl.trim() ? { testUrl: form.testUrl.trim() } : {}),
        enabled: form.enabled, ...(form.env.trim() ? { env: form.env.trim() } : {}), envValues,
      });
      onError(`连接器 ${form.name.trim()} 已保存（新会话生效）`, "info");
      setForm(null); refresh();
    } catch (e: any) { onError(e.message); }
    finally { setSaving(false); }
  };
  const del = async (s: McpServer) => {
    if (!(await uiConfirm(`删除连接器 ${s.name}？（workspace.json 登记移除；新增专用插件的连接器请在插件区卸载）`, { danger: true }))) return;
    try { await api("/mcp/servers", { name: s.name }, { method: "DELETE" }); onError(`${s.name} 已删除`, "info"); refresh(); }
    catch (e: any) { onError(e.message); }
  };
  const toggle = async (s: McpServer) => {
    if (toggling[s.name]) return;
    setToggling((t) => ({ ...t, [s.name]: true }));
    setServers((xs) => xs.map((x) => (x.name === s.name ? { ...x, enabled: !s.enabled } : x))); // 乐观更新，失败回滚
    try {
      const r = await api<{ reloadedSessions: number }>("/mcp/toggle", { name: s.name, enabled: !s.enabled });
      onError(`${s.name} 已${!s.enabled ? "启用" : "停用"}（重建 ${r.reloadedSessions ?? 0} 个会话）`, "info");
      refresh();
    } catch (e: any) { onError(`${s.name} 切换失败：${e.message}（已回滚）`); refresh(); }
    finally { setToggling((t) => { const { [s.name]: _drop, ...rest } = t; return rest; }); }
  };
  const test = async (s: McpServer) => {
    setStatus((x) => ({ ...x, [s.name]: "测试中…" }));
    try { const r = await api<{ ok: boolean; message: string }>("/mcp/test", { name: s.name }); setStatus((x) => ({ ...x, [s.name]: `${r.ok ? "✓" : "✕"} ${r.message}` })); }
    catch (e: any) { setStatus((x) => ({ ...x, [s.name]: `! ${e.message}` })); }
  };
  const previewTools = async (s: McpServer) => {
    setToolsLoading(s.name);
    try { const r = await api<{ ok: boolean; message: string; tools?: { name: string; description?: string }[] }>(`/mcp/servers/${encodeURIComponent(s.name)}/tools`); setToolsView({ name: s.name, ...r }); }
    catch (e: any) { setToolsView({ name: s.name, ok: false, message: String(e?.message ?? e) }); }
    finally { setToolsLoading(""); }
  };
  const reloadSessions = async (name: string) => {
    try { const r = await api<{ reloadedSessions: number }>("/mcp/reload", {}); setStatus((x) => ({ ...x, [name]: `✓ 已重载 ${r.reloadedSessions ?? 0} 个会话` })); }
    catch (e: any) { setStatus((x) => ({ ...x, [name]: `! ${e.message}` })); }
  };
  const patchForm = (p: Partial<McpForm>) => setForm((f) => (f ? { ...f, ...p } : f));

  return <section aria-label="MCP 连接器">
    <header className="set-head">
      <strong>连接器</strong>
      <span className="set-hint" title="启停销毁旧会话；新会话按当前工作区登记加载">MCP 工具的接入开关，改动新会话生效</span>
      <div className="set-head-actions">
        <button onClick={refresh} title="重新拉取连接器列表">刷新</button>
        <button className="primary" onClick={openAdd}>+ 新增连接器</button>
      </div>
    </header>
    <div className="list">
      {servers.map((s) => {
        const ready = envReady[s.name];
        const hasEnv = Boolean(s.env);
        const envHint = hasEnv && !ready ? `在连接器编辑里填 ${s.env} 的值，或写 ~/.pi/workspaces/.env 后「重载会话」免重启生效` : "";
        return <article className="row-card conn-card" key={s.name}>
          <button className={s.enabled ? "switch on" : "switch"} disabled={!!toggling[s.name]} onClick={() => toggle(s)} aria-label={`${s.name} 开关`}><i/></button>
          <div className="row-body">
            {/* 状态灯并入 chips 行不独占一行；路径降为 12px --text-3（完整值进 title） */}
            <div className="plug-head"><strong>{s.name}</strong>
              {hasEnv && <span className={ready ? "pill ok" : "pill warn"}>{ready ? "凭据就绪" : `缺 ${s.env}`}</span>}
              {s.masked && <span className="pill" title="envValues 服务端脱敏（尾4位回显；原样回传=不改）">凭据已脱敏</span>}
              <span className={s.enabled ? "pill ok" : "pill warn"} title="启停销毁旧会话，新会话按当前登记加载"><i className={s.enabled ? "set-lamp ok" : "set-lamp"} aria-hidden="true" />{s.enabled ? "已启用" : "已停用"}</span>
            </div>
            <code className="conn-path" title={s.path || s.testUrl || ""}>{s.path || s.testUrl || "-"}</code>
            {Object.keys(s.envValues ?? {}).length > 0 && <div className="plug-roles">{Object.entries(s.envValues ?? {}).map(([k, v]) => <code className="usage-model" key={k} title="脱敏回显：提交原样=不改动">{k}={v}</code>)}</div>}
            {(status[s.name] || envHint) && <p className="conn-status">{status[s.name] ?? ""}{status[s.name] && envHint ? " · " : ""}{envHint}</p>}
            {/* 单行动作：连接测试/工具预览常驻 .plink；低频项收进「⋯」；删除 .danger-btn + uiConfirm */}
            <div className="conn-actions">
              <button className="plink" onClick={() => test(s)}>连接测试</button>
              <button className="plink" onClick={() => previewTools(s)} disabled={toolsLoading === s.name}>{toolsLoading === s.name ? "探测中…" : "工具预览"}</button>
              <details className="card-menu">
                <summary aria-label="更多操作" title="重载会话 / 编辑">⋯</summary>
                <div className="card-menu-pop">
                  <button className="plink" onClick={(e) => { e.currentTarget.closest("details")?.removeAttribute("open"); reloadSessions(s.name); }}>重载会话</button>
                  <button className="plink" onClick={(e) => { e.currentTarget.closest("details")?.removeAttribute("open"); openEdit(s); }}>编辑</button>
                </div>
              </details>
              <button className="danger-btn" onClick={() => del(s)}>删除</button>
            </div>
          </div>
        </article>;
      })}
      {!servers.length && <div className="set-empty">
        <i aria-hidden="true">🔌</i>
        <strong>还没有连接器</strong>
        <p>点右上「+ 新增连接器」：本地扩展填 path，HTTP MCP 填服务地址。</p>
      </div>}
    </div>
    {form && <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setForm(null); }}>
      <div className="modal pin-modal" role="dialog" aria-label={form.mode === "add" ? "新增连接器" : `编辑连接器 ${form.name}`}>
        <div className="modal-head"><strong>{form.mode === "add" ? "新增 MCP 连接器" : `编辑连接器 · ${form.name}`}</strong><button className="modal-x" aria-label="关闭" onClick={() => setForm(null)}>×</button></div>
        <div className="mcp-form-grid">
          <label><span>名称（连接器 ID，字母数字-_）</span><input aria-label="连接器名称" value={form.name} disabled={form.mode === "edit"} onChange={(e) => patchForm({ name: e.target.value })} placeholder="如 dbx / nacos" /></label>
          <label><span>本地扩展 path（与 testUrl 至少其一；相对路径相对 pi-workflows 根）</span><input aria-label="path" value={form.path} onChange={(e) => patchForm({ path: e.target.value })} placeholder="_shared/extensions/api-test-mcp.ts" /></label>
          <label><span>HTTP MCP testUrl（远程 server；探测工具清单用）</span><input aria-label="testUrl" value={form.testUrl} onChange={(e) => patchForm({ testUrl: e.target.value })} placeholder="https://mcp.example.com/mcp" /></label>
          <label><span>凭据环境变量名（探测/调用时作为 Authorization 头取值）</span><input aria-label="env 变量名" value={form.env} onChange={(e) => patchForm({ env: e.target.value })} placeholder="如 YUNXIAO_TOKEN" /></label>
          <div>
            <span style={{ display: "block", fontSize: 12, color: "var(--text-3)", marginBottom: 4 }}>凭据键值（脱敏回显 ***xxx 原样提交=不改；authorization 键可自定义头）</span>
            {form.envValues.map((kv, i) => <div className="mcp-kv" key={i}>
              <input aria-label={`凭据键 ${i + 1}`} value={kv.k} placeholder="KEY" onChange={(e) => patchForm({ envValues: form.envValues.map((x, k) => (k === i ? { ...x, k: e.target.value } : x)) })} />
              <input aria-label={`凭据值 ${i + 1}`} value={kv.v} placeholder="***尾4（留空/原样=不改）" onChange={(e) => patchForm({ envValues: form.envValues.map((x, k) => (k === i ? { ...x, v: e.target.value } : x)) })} />
              <button className="mcp-kv-del" aria-label={`删除凭据 ${i + 1}`} onClick={() => patchForm({ envValues: form.envValues.filter((_, k) => k !== i) })}>×</button>
            </div>)}
            <button className="mcp-kv-add" onClick={() => patchForm({ envValues: [...form.envValues, { k: "", v: "" }] })}>+ 加一条凭据</button>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}><input type="checkbox" checked={form.enabled} onChange={(e) => patchForm({ enabled: e.target.checked })} /><span style={{ margin: 0 }}>保存后立即启用</span></label>
        </div>
        <div className="confirm-btns" style={{ marginTop: 10 }}>
          <button className="confirm-cancel" onClick={() => setForm(null)}>取消</button>
          <button className="confirm-ok" disabled={saving || !form.name.trim() || (!form.path.trim() && !form.testUrl.trim())} onClick={save}>{saving ? "保存中…" : "保存"}</button>
        </div>
      </div>
    </div>}
    {toolsView && <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setToolsView(null); }}>
      <div className="modal tools-modal" role="dialog" aria-label={`工具预览 ${toolsView.name}`}>
        <div className="modal-head"><strong>工具预览 · {toolsView.name}</strong><button className="modal-x" aria-label="关闭" onClick={() => setToolsView(null)}>×</button></div>
        <p style={{ fontSize: 12, color: toolsView.ok ? "var(--success)" : "var(--danger)", margin: "0 0 8px" }}>{toolsView.ok ? "✓" : "✕"} {toolsView.message}</p>
        {toolsView.tools?.length ? <ul className="tools-list">{toolsView.tools.map((t) => <li key={t.name}><code>{t.name}</code>{t.description && <em>{t.description}</em>}</li>)}</ul>
          : <p style={{ fontSize: 12, color: "var(--text-3)" }}>{toolsView.ok ? "该 server 未声明工具" : "本地扩展（path）无 tools/list 通道——工具清单看会话工具表或插件安装确认卡"}</p>}
        <div className="confirm-btns" style={{ marginTop: 10 }}><button className="confirm-ok" onClick={() => setToolsView(null)}>关闭</button></div>
      </div>
    </div>}
  </section>;
}

// ---------- 页壳 ----------
// pi:refresh 全局刷新 → reloadTick 递增（插件/连接器两面板拆分后各自监听，互不依赖）
function useReloadTick() {
  const [reloadTick, setReloadTick] = useState(0);
  useEffect(() => {
    const onRefresh = () => setReloadTick((t) => t + 1); // 全局刷新（其他面板改配置后同步）
    window.addEventListener("pi:refresh", onRefresh);
    return () => window.removeEventListener("pi:refresh", onRefresh);
  }, []);
  return reloadTick;
}

// 插件独立面板（owner：「把插件增加个菜单独立出来」）：安装/授权/升级/卸载全部自洽；#/plugins 直达
export function PluginsPanel({ onError }: { onError: (e: string) => void }) {
  const reloadTick = useReloadTick();
  return <section className="page">
    <div className="notice"><span>◇</span><div><b>插件</b><p title="安装走供应链闸门：确认卡预览工具与敏感面、默认不授权任何角色；升级只提醒不自动升。">装插件即装「供应链闸门」——插件工具默认对模型不可见，授权角色后才可见可用。</p></div></div>
    <PluginsSection onError={onError} reloadTick={reloadTick} />
  </section>;
}

// MCP 连接器面板：插件区已拆到 PluginsPanel，本页只留连接器（老 #/mcp 深链仍落这里）；接口测试卡随页保留
export function McpPanel({ onError }: { onError: (e: string) => void }) {
  const reloadTick = useReloadTick();
  return <section className="page">
    <div className="notice"><span>◇</span><div><b>MCP 连接器</b><p title="连接器表单化管理 workspace.json 登记：本地扩展填 path，HTTP MCP 填服务地址，凭据脱敏回显；启停销毁旧会话，改动新会话生效。">MCP 连接器：项目级 extension 接入与凭据——启停销毁旧会话，改动新会话生效。</p></div></div>
    <ApiTestCard onError={onError} />
    <ConnectorsSection onError={onError} reloadTick={reloadTick} />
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
  const [saving, setSaving] = useState(false);
  useEffect(() => { setSteps(null); api<{ cfg: ApiTestCfg | null; credReady: boolean }>("/apitest").then((d) => { setCfg(d.cfg); setCredReady(d.credReady); }).catch((e) => onError(e.message)); }, []);
  window.addEventListener("pi:refresh", () => { api<{ cfg: ApiTestCfg | null; credReady: boolean }>("/apitest").then((d) => { setCfg(d.cfg); setCredReady(d.credReady); }).catch(() => {}); });
  const save = async () => {
    if (saving) return; // 第二批任务3：提交中禁止重复提交
    setSaving(true);
    try { const r = await api<{ ok: boolean; cfg: ApiTestCfg }>("/apitest", { cfg: draft }); setCfg(r.cfg); setEditing(false); window.dispatchEvent(new Event("pi:refresh")); }
    catch (e: any) { onError(e.message); }
    finally { setSaving(false); }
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
        {F("baseUrl", "baseUrl", "https://test-env.example.com")}
        {F("loginPath", "登录接口", "/api/auth/login")}
        {F("userEnv", "账号环境变量名", "TEST_APP_USER")}
        {F("passEnv", "密码环境变量名", "TEST_APP_PASS")}
        {F("userKey", "账号字段名", "username")}
        {F("passKey", "密码字段名", "password")}
        {F("extraBody", "额外登录参数(JSON)", '{"key":"value"}')}
        {F("tokenField", "token字段路径", "data.token")}
        {F("probePath", "探活只读接口（可选）", "/api/xxx/detail")}
        <div style={{display:"flex",gap:8}}><button className="primary" onClick={save} disabled={saving}>{saving ? "保存中…" : "保存"}</button><button onClick={() => setEditing(false)}>取消</button></div>
      </div> : <div style={{display:"flex",gap:8,marginTop:8}}>
        <button onClick={() => { setDraft(cfg ?? {}); setEditing(true); }}>{cfg ? "编辑配置" : "去配置"}</button>
        {cfg && <button onClick={runTest} disabled={testing}>{testing ? "测试中…" : "测试登录"}</button>}
      </div>}
      {steps && <div className="apitest-steps">{steps.map((s) => <p key={s.step}>{s.ok ? "✓" : "✕"} {s.step}：{s.message}</p>)}</div>}
    </div>
  </div>;
}
