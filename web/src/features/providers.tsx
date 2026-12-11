// v8-P2 自 panels.tsx 拆出：providers
// TEAM-DEPLOY A3 个人化：登录后 GET /providers 只回本人已配 key 的供应商；「添加 key」改从共享目录
// （GET /providers/catalog，无 key 信息）下拉选模板自动填 baseUrl/api/models；页头加本人 usage 聚合卡
// （GET /providers/usage → totals/byModel/recent）。key 本身服务端从不下发，界面只显状态（脱敏展示）。
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { Modal } from "../components/Modal"; // P3 弹窗化：新增/编辑供应商收进通用弹窗（lock=true 防丢输入）
import type { Provider, ProviderPreset } from "../ui";
import { uiConfirm, uiPrompt } from "../ui";
import "./providers-page.css"; // 分区页私有补充（卡片「⋯」菜单）；公共骨架在 style.css「设置中心分区页公共样式」，表单壳在 ../provider-form.css

interface UsageRun { at: string; model?: string; inTok?: number; outTok?: number; ms?: number }
interface UsageSummary { operator: string; totals: { inTok: number; outTok: number; ms: number }; byModel: Record<string, { inTok: number; outTok: number; runs: number }>; recent: UsageRun[] }
type LastTest = NonNullable<Provider["lastTest"]>;
const fmtTok = (n?: number) => !n ? "0" : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

export function Providers({ onError }: { onError: (e: string, level?: any) => void }) {
  const [items, setItems] = useState<Provider[]>([]);
  const [def, setDef] = useState<{ defaultProvider: string; defaultModel: string }>({ defaultProvider: "", defaultModel: "" });
  const [status, setStatus] = useState<Record<string, string>>({});
  // P2.2 统一表单：新增与编辑共用一个窗口——编辑=预填现值+名称锁定；key 编辑模式留空=不变
  const [form, setForm] = useState<null | { mode: "add" | "edit"; name: string; key: string; url: string; api: Provider["api"]; models: { id: string; contextWindow?: number; maxTokens?: number }[] }>(null);
  const [modelDraft, setModelDraft] = useState(""); const [discovering, setDiscovering] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [saving, setSaving] = useState(false); // 第二批任务3：保存提交中（禁用按钮防双击重复提交）
  const [formError, setFormError] = useState(""); // P3 弹窗化：保存/获取模型的错误留在弹窗内提示，不弹全局 toast
  const formBodyRef = useRef<HTMLDivElement>(null); // 弹窗打开时焦点落到第一个可用输入框
  const formOpen = form !== null;
  useEffect(() => { if (formOpen) formBodyRef.current?.querySelector<HTMLElement>("input:not(:disabled)")?.focus(); }, [formOpen]);
  // A3：共享模型目录（无 key 信息）——「添加 key」下拉数据源；选中即预填 baseUrl/api/models
  const [catalog, setCatalog] = useState<Provider[]>([]);
  // F3：厂商预设目录 + 最近一次连接测试结果（服务端持久化；测试后即时更新）
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [lastTests, setLastTests] = useState<Record<string, LastTest>>({});
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const refresh = () => { api<Provider[]>("/providers").then(setItems).catch((e) => onError(e.message)); api<UsageSummary>("/providers/usage").then(setUsage).catch(() => setUsage(null)); };
  useEffect(() => { refresh(); refreshDef(); api<Provider[]>("/providers/catalog").then(setCatalog).catch(() => setCatalog([])); api<ProviderPreset[]>("/providers/presets").then(setPresets).catch(() => setPresets([])); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // 持久化的 lastTest 只作初值——本地刚测过的更新不被刷新覆盖
  useEffect(() => { setLastTests((m) => { const next = { ...m }; for (const p of items) if (p.lastTest && !next[p.name]) next[p.name] = p.lastTest; return next; }); }, [items]);
  const refreshDef = () => api<{ defaultProvider: string; defaultModel: string }>("/settings").then((x) => setDef({ defaultProvider: x.defaultProvider, defaultModel: x.defaultModel })).catch(() => {});
  const patchForm = (p: Partial<NonNullable<typeof form>>) => setForm((x) => (x ? { ...x, ...p } : x));
  const openAdd = () => setForm({ mode: "add", name: "", key: "", url: "", api: "openai-completions", models: [] });
  const openEdit = (p: Provider) => setForm({ mode: "edit", name: p.name, key: "", url: p.baseUrl ?? "", api: p.api, models: p.models.map((m) => ({ id: m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens })) });
  const closeForm = () => { setForm(null); setModelDraft(""); setFormError(""); };
  // 已配置（有密钥或自定义）进主列表；pi 注册表写入的无密钥目录条目折叠到底部，避免刷屏
  const configured = items.filter((p) => p.hasKey || p.custom);
  const unconfigured = items.filter((p) => !p.hasKey && !p.custom);
  const test = async (name: string) => { setStatus((x) => ({ ...x, [name]: "测试中…" })); try { const r = await api<{ ok: boolean; message: string; at?: string; total?: number; passed?: number; models?: LastTest["models"] }>("/providers/test", { name }); setStatus((x) => ({ ...x, [name]: `${r.ok ? "✓" : "✕"} ${r.message}` })); if (r.at && r.total != null && r.passed != null && r.models) setLastTests((x) => ({ ...x, [name]: { at: r.at!, total: r.total!, passed: r.passed!, models: r.models! } })); } catch (e: any) { onError(e.message); } };
  const fetchModels = async (name: string) => { setStatus((x) => ({ ...x, [name]: "获取模型中…" })); try { const r = await api<{ count: number; endpoint: string }>("/providers/models", { name }); setStatus((x) => ({ ...x, [name]: `✓ 已获取 ${r.count} 个模型` })); await refresh(); } catch (e: any) { onError(e.message); } };
  const addManualModel = () => { const id = modelDraft.trim(); if (id && form && !form.models.some((m) => m.id === id)) patchForm({ models: [...form.models, { id }] }); setModelDraft(""); };
  // P3 弹窗内「获取模型」：用表单里的 Base URL / Key / API 格式调 discover（不需先保存）；
  // 结果与已有手工添加的模型合并去重（已有条目连同上下文/输出设置原样保留，新发现的追加在后）；Base URL 为空就在弹窗内提示，不发请求。
  const discover = async () => {
    if (!form) return;
    if (!form.url.trim()) { setFormError("请先填写 Base URL，再获取模型"); return; }
    setFormError(""); setDiscovering(true);
    try {
      const r = await api<{ baseUrl: string; models: string[] }>("/providers/discover", { baseUrl: form.url, apiKey: form.key, api: form.api });
      const known = new Map(form.models.map((m) => [m.id, m]));
      const merged = [...new Set([...r.models, ...form.models.map((m) => m.id)])].map((id) => known.get(id) ?? { id });
      patchForm({ url: r.baseUrl, models: merged });
    } catch (e: any) { setFormError(e.message); } finally { setDiscovering(false); }
  };
  const del = async (name: string) => {
    if (!(await uiConfirm(`删除供应商 ${name}？（模型目录、密钥与自定义配置一并移除，不可恢复）`, { danger: true }))) return;
    try {
      const r = await api<{ removed?: string[] }>("/providers", { name }, { method: "DELETE" });
      onError(`${name} 已删除${Array.isArray(r.removed) && r.removed.length ? `（${r.removed.join("、")}）` : ""}`, "info");
      window.dispatchEvent(new Event("pi:refresh"));
      await refresh();
    } catch (e: any) { onError(e.message); }
  };
  const prune = async () => {
    if (!(await uiConfirm(`清理 ${unconfigured.length} 个未配置密钥的目录条目？（只删无密钥且非自定义的模型目录，被角色/内核默认引用的自动跳过）`, { danger: true }))) return;
    setPruning(true);
    try {
      const r = await api<{ pruned: string[]; skipped: { name: string; reason: string }[] }>("/providers/prune", {});
      onError(`已清理 ${r.pruned.length} 个未配置目录条目${r.skipped.length ? `；${r.skipped.length} 个被引用跳过` : ""}`, "info");
      window.dispatchEvent(new Event("pi:refresh"));
      await refresh();
    } catch (e: any) { onError(e.message); } finally { setPruning(false); }
  };
  const setDefaultModel = async (provider: string, model: string) => { try { await api("/settings", { defaultProvider: provider, defaultModel: model }); await refreshDef(); } catch (e: any) { onError(e.message); } };
  const setDefaultProvider = async (provider: string) => { const first = configured.find((x) => x.name === provider)?.models[0]; try { await api("/settings", { defaultProvider: provider, defaultModel: first?.id ?? "" }); await refreshDef(); } catch (e: any) { onError(e.message); } };
  // A3：目录下拉选中 → 预填名称/Base URL/API 格式/初始模型（key 仍需手填，目录不含任何凭据）
  const pickCatalog = (name: string) => {
    const hit = catalog.find((p) => p.name === name);
    if (!hit || !form) return;
    patchForm({ mode: "add", name: hit.name, url: hit.baseUrl ?? "", api: hit.api, models: hit.models.map((m) => ({ id: m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens })) });
  };
  // F3：厂商预设选中 → 预填（同目录下拉；表单仍可改）
  const pickPreset = (name: string) => {
    const hit = presets.find((x) => x.name === name);
    if (!hit || !form) return;
    patchForm({ mode: "add", name: hit.name, url: hit.baseUrl, api: hit.api, models: hit.models.map((id) => ({ id })) });
  };
  const save = async () => {
    if (!form || saving) return; // 提交中直接返回，杜绝双击重复提交
    const body: Record<string, unknown> = { name: form.name.trim(), baseUrl: form.url.trim(), api: form.api, models: form.models };
    if (form.mode === "add" || form.key) body.apiKey = form.key;
    setSaving(true);
    try { await api("/providers", body); closeForm(); window.dispatchEvent(new Event("pi:refresh")); refresh(); } catch (e: any) { setFormError(e.message); } finally { setSaving(false); } // P3：失败留在弹窗内提示
  };
  return <section className="page">
    <div className="notice"><span>⊕</span><div><b>AI 供应商</b><p title="密钥写入本人 auth 文件（多人模式各人各 key，互不可见）；模型目录来自共享 models-store.json，服务端聚合下发。">密钥只写不显，脱敏展示。</p></div></div>
    <header className="set-head">
      <strong>AI 供应商</strong>
      <span className="set-hint" title="从共享目录或厂商预设下拉选择可自动填 Base URL / API / 常用模型（密钥仍需手填）；配置后在角色设置里选默认模型即可调用。">共享目录与厂商预设可自动填模板</span>
      <div className="set-head-actions"><button className="primary" onClick={openAdd}>+ 新增供应商</button></div>
    </header>
    {usage && <div className="usage-card" aria-label="我的用量">
      <div className="usage-head"><strong>我的用量{usage.operator && usage.operator !== "legacy" ? ` · ${usage.operator}` : ""}</strong><span className="pill">本人成本聚合</span></div>
      <div className="usage-totals">
        <span>输入 <b>{fmtTok(usage.totals.inTok)}</b> tok</span>
        <span>输出 <b>{fmtTok(usage.totals.outTok)}</b> tok</span>
        <span>累计 <b>{Math.round(usage.totals.ms / 1000)}s</b></span>
        <span>回合 <b>{Object.values(usage.byModel).reduce((a, b) => a + b.runs, 0)}</b></span>
      </div>
      {/* 总数常驻；按模型明细 + 近期回合收进 details（复用 .usage-recent 折叠样式） */}
      {(Object.keys(usage.byModel).length > 0 || (usage.recent?.length ?? 0) > 0) && <details className="usage-recent">
        <summary>用量明细（按模型 {Object.keys(usage.byModel).length} · 近期回合 {usage.recent?.length ?? 0}）</summary>
        {Object.keys(usage.byModel).length > 0 && <div className="usage-bymodel">
          {Object.entries(usage.byModel).map(([m, v]) => <code key={m} className="usage-model" title={`${m}：输入 ${v.inTok} / 输出 ${v.outTok} tok · ${v.runs} 回合`}>{m} <em>{fmtTok(v.inTok + v.outTok)}tok/{v.runs}回合</em></code>)}
        </div>}
        {usage.recent?.length > 0 && <table><tbody>{usage.recent.slice(0, 10).map((r, i) => <tr key={i}><td>{new Date(r.at).toLocaleString()}</td><td><code>{r.model ?? "-"}</code></td><td>{fmtTok(r.inTok)}→{fmtTok(r.outTok)} tok</td><td>{r.ms ? `${Math.round(r.ms / 1000)}s` : ""}</td></tr>)}</tbody></table>}
      </details>}
    </div>}
    {form && <Modal className="provider-modal" lock title={form.mode === "add" ? "新增供应商" : `编辑供应商 · ${form.name}`} onClose={closeForm}>
      <p className="provider-form-desc">{form.mode === "add" ? "配置一个自定义 API 端点和初始模型。" : "改地址/格式后模型目录保留；可增删模型或改上下文与输出。"}</p>
      <div className="provider-form-body" ref={formBodyRef}>
        {form.mode === "add" && presets.length > 0 && <label className="set-field"><span>厂商预设（自动填模板）</span>
          <select aria-label="厂商预设" value="" onChange={(e) => pickPreset(e.target.value)}>
            <option value="">选择预设…（自动填 Base URL / API / 常用模型）</option>
            {presets.map((x) => <option key={x.name} value={x.name} title={x.evidence}>{x.name} · {x.baseUrl}</option>)}
          </select>
        </label>}
        {form.mode === "add" && catalog.length > 0 && <label className="set-field"><span>从共享目录添加（自动填模板）</span>
          <select aria-label="共享目录供应商" value="" onChange={(e) => pickCatalog(e.target.value)}>
            <option value="">选择目录项…（自动填 Base URL / API / 模型）</option>
            {catalog.map((p) => <option key={p.name} value={p.name} disabled={configured.some((x) => x.name === p.name)}>{p.name}{configured.some((x) => x.name === p.name) ? "（已配置）" : ""}</option>)}
          </select>
        </label>}
        <label className="set-field"><span>名称（供应商 ID）</span><input placeholder="如：zhipu-glm" value={form.name} disabled={form.mode === "edit"} title={form.mode === "edit" ? "名称是供应商身份，不可改；如需换名请新建" : undefined} onChange={(e) => patchForm({ name: e.target.value })}/></label>
        <label className="set-field"><span>Base URL</span><input className="url-input" placeholder="https://api.example.com/v1" value={form.url} onChange={(e) => patchForm({ url: e.target.value })}/></label>
        <label className="set-field"><span>API Key</span><input type="password" placeholder={form.mode === "add" ? "输入 API Key" : "不填 = 保持现有 Key 不变"} value={form.key} onChange={(e) => patchForm({ key: e.target.value })}/></label>
        <label className="set-field"><span>API 格式</span><select value={form.api} onChange={(e) => patchForm({ api: e.target.value as Provider["api"], ...(form.mode === "add" ? { models: [] } : {}) })}><option value="anthropic-messages">Anthropic Messages (/v1/messages)</option><option value="openai-completions">Chat Completions (/chat/completions)</option><option value="openai-responses">Responses (/responses)</option></select></label>
        <div className="model-builder">
          <div className="model-builder-head"><div><strong>{form.mode === "add" ? "初始模型" : "模型目录"}</strong><small>{form.models.length} 个</small></div>{form.api !== "anthropic-messages" && <button onClick={discover} disabled={discovering} title={form.mode === "edit" && !form.key ? "现有 Key 不可读——自动获取需重新粘贴一次 Key；失败原因会显示在弹窗内" : "用上方 Base URL / Key / API 格式拉取端点模型列表，与已添加模型合并去重"}>{discovering ? "获取中…" : "获取模型"}</button>}</div>
          <div className="model-input"><input placeholder="输入模型 ID，如 gpt-5.6" value={modelDraft} onChange={(e) => setModelDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addManualModel(); } }}/><button onClick={addManualModel} disabled={!modelDraft.trim()}>+ 添加模型</button></div>
          <div className="model-list">{form.models.map((m) => <div className="model-row" key={m.id}><code>{m.id}</code><input className="ctx-input" type="number" placeholder="上下文 128000" value={m.contextWindow ?? ""} onChange={(e) => patchForm({ models: form.models.map((x) => x.id === m.id ? { ...x, contextWindow: Number(e.target.value) || undefined } : x) })}/><input className="ctx-input" type="number" placeholder="输出 16384" value={m.maxTokens ?? ""} onChange={(e) => patchForm({ models: form.models.map((x) => x.id === m.id ? { ...x, maxTokens: Number(e.target.value) || undefined } : x) })}/><button aria-label={`删除 ${m.id}`} onClick={() => patchForm({ models: form.models.filter((x) => x.id !== m.id) })}>×</button></div>)}{!form.models.length && <p>{form.mode === "add" ? "还没有模型。可手动添加，或从 OpenAI 兼容端点自动获取。" : "模型目录为空——保存将保留服务端现存目录，或在上方手动添加。"}</p>}</div>
        </div>
      </div>
      {formError && <p className="provider-form-error" role="alert">{formError}</p>}
      <div className="provider-form-foot"><p><span>i</span> {form.mode === "add" ? "添加供应商前，请至少添加一个模型。" : "Key 留空 = 保持不变；保存后新会话生效。"}</p><div><button className="plink" onClick={closeForm}>取消</button><button className="primary" onClick={save} disabled={saving || (form.mode === "add" ? (!form.name.trim() || !form.url.trim() || !form.key || !form.models.length) : (!form.url.trim() || (!form.key && !(items.find((x) => x.name === form.name)?.hasKey))))}>{saving ? "保存中…" : "保存"}</button></div></div>
    </Modal>}
    {/* 主按钮常驻标题行右侧（.set-head-actions），不随弹窗开合消失 */}
    <div className="provider-grid">{configured.map((p) => <article className={`provider-card ${def.defaultProvider === p.name ? "is-default" : ""}`} key={p.name}>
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
      {lastTests[p.name] && <details className="last-test">
        <summary>上次测试：{new Date(lastTests[p.name].at).toLocaleString()} · 通过 {lastTests[p.name].passed}/{lastTests[p.name].total}</summary>
        <table className="last-test-models"><tbody>{lastTests[p.name].models.map((m) => <tr key={m.id}><td><code>{m.id}</code></td><td>{m.ok ? "✓" : "✕"}</td><td>{m.ms != null ? `${m.ms}ms` : ""}</td><td>{m.error ?? ""}</td></tr>)}</tbody></table>
      </details>}
      <div className="provider-links">
        <button className="plink" onClick={() => test(p.name)}>连接测试</button>
        <button className="plink" onClick={() => openEdit(p)}>编辑</button>
        {/* 低频操作收进「⋯」菜单：设为默认 / 获取模型 / 删除（danger-btn + uiConfirm） */}
        <details className="card-menu">
          <summary aria-label="更多操作" title="设为默认 / 获取模型 / 删除">⋯</summary>
          <div className="card-menu-pop">
            {def.defaultProvider === p.name
              ? <span className="plink disabled">当前默认</span>
              : <button className="plink" onClick={(e) => { e.currentTarget.closest("details")?.removeAttribute("open"); setDefaultProvider(p.name); }}>设为默认 Provider</button>}
            <button className="plink" onClick={(e) => { e.currentTarget.closest("details")?.removeAttribute("open"); fetchModels(p.name); }}>获取模型</button>
            {p.custom && <button className="danger-btn" onClick={() => del(p.name)}>删除</button>}
          </div>
        </details>
      </div>
    </article>)}</div>
    {!configured.length && !form && <p className="empty-dir">还没有已配置的供应商——点上方「+ 新增供应商」。</p>}
    {unconfigured.length > 0 && <details className="provider-extra">
      <summary>
        <strong>未配置目录（{unconfigured.length}）</strong>
        <em>pi 内置注册表写入的模型目录 · 无密钥不可调用</em>
        <button className="plink del" disabled={pruning} onClick={(e) => { e.preventDefault(); e.stopPropagation(); prune(); }}>{pruning ? "清理中…" : "一键清理"}</button>
      </summary>
      <div className="provider-extra-names">{unconfigured.map((p) => <code key={p.name}>{p.name}</code>)}</div>
    </details>}
  </section>;
}
