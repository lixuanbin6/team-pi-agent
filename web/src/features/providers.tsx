// v8-P2 自 panels.tsx 拆出：providers
import { useEffect, useRef, useState } from "react";
import { api, base } from "../api";
import type { Mcp, Provider, Role, Task } from "../ui";
import { uiConfirm, uiPrompt, uiPick } from "../ui";
export function Providers({ onError }: { onError: (e: string, level?: any) => void }) {
  const [items, setItems] = useState<Provider[]>([]);
  const [def, setDef] = useState<{ defaultProvider: string; defaultModel: string }>({ defaultProvider: "", defaultModel: "" });
  const [status, setStatus] = useState<Record<string, string>>({});
  // P2.2 统一表单：新增与编辑共用一个窗口——编辑=预填现值+名称锁定；key 编辑模式留空=不变
  const [form, setForm] = useState<null | { mode: "add" | "edit"; name: string; key: string; url: string; api: Provider["api"]; models: { id: string; contextWindow?: number; maxTokens?: number }[] }>(null);
  const [modelDraft, setModelDraft] = useState(""); const [discovering, setDiscovering] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [saving, setSaving] = useState(false); // 第二批任务3：保存提交中（禁用按钮防双击重复提交）
  const refresh = () => api<Provider[]>("/providers").then(setItems).catch((e) => onError(e.message)); useEffect(() => { refresh(); refreshDef(); }, []);
  const refreshDef = () => api<{ defaultProvider: string; defaultModel: string }>("/settings").then((x) => setDef({ defaultProvider: x.defaultProvider, defaultModel: x.defaultModel })).catch(() => {});
  const patchForm = (p: Partial<NonNullable<typeof form>>) => setForm((x) => (x ? { ...x, ...p } : x));
  const openAdd = () => setForm({ mode: "add", name: "", key: "", url: "", api: "openai-completions", models: [] });
  const openEdit = (p: Provider) => setForm({ mode: "edit", name: p.name, key: "", url: p.baseUrl ?? "", api: p.api, models: p.models.map((m) => ({ id: m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens })) });
  const closeForm = () => { setForm(null); setModelDraft(""); };
  // 已配置（有密钥或自定义）进主列表；pi 注册表写入的无密钥目录条目折叠到底部，避免刷屏
  const configured = items.filter((p) => p.hasKey || p.custom);
  const unconfigured = items.filter((p) => !p.hasKey && !p.custom);
  const test = async (name: string) => { setStatus((x) => ({ ...x, [name]: "测试中…" })); try { const r = await api<{ ok: boolean; message: string }>("/providers/test", { name }); setStatus((x) => ({ ...x, [name]: `${r.ok ? "✓" : "✕"} ${r.message}` })); } catch (e: any) { onError(e.message); } };
  const fetchModels = async (name: string) => { setStatus((x) => ({ ...x, [name]: "获取模型中…" })); try { const r = await api<{ count: number; endpoint: string }>("/providers/models", { name }); setStatus((x) => ({ ...x, [name]: `✓ 已获取 ${r.count} 个模型` })); await refresh(); } catch (e: any) { onError(e.message); } };
  const addManualModel = () => { const id = modelDraft.trim(); if (id && form && !form.models.some((m) => m.id === id)) patchForm({ models: [...form.models, { id }] }); setModelDraft(""); };
  const discover = async () => { if (!form) return; setDiscovering(true); try { const r = await api<{ baseUrl: string; models: string[] }>("/providers/discover", { baseUrl: form.url, apiKey: form.key, api: form.api }); patchForm({ url: r.baseUrl, models: r.models.map((id) => ({ id })) }); } catch (e: any) { onError(e.message); } finally { setDiscovering(false); } };
  const del = async (name: string) => {
    if (!(await uiConfirm(`删除供应商 ${name}？（模型目录、密钥与自定义配置一并移除，不可恢复）`, { danger: true }))) return;
    try {
      const r = await fetch(base + "/providers", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
      const d = await r.json().catch(() => ({}) as any);
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      onError(`${name} 已删除${Array.isArray(d.removed) && d.removed.length ? `（${d.removed.join("、")}）` : ""}`, "info");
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
  const save = async () => {
    if (!form || saving) return; // 提交中直接返回，杜绝双击重复提交
    const body: Record<string, unknown> = { name: form.name.trim(), baseUrl: form.url.trim(), api: form.api, models: form.models };
    if (form.mode === "add" || form.key) body.apiKey = form.key;
    setSaving(true);
    try { await api("/providers", body); closeForm(); window.dispatchEvent(new Event("pi:refresh")); refresh(); } catch (e: any) { onError(e.message); } finally { setSaving(false); }
  };
  return <section className="page">
    <div className="notice"><span>⊕</span><div><b>AI 供应商</b><p>密钥写入 ~/.pi/agent/auth.json（pi 引擎真源）；模型目录来自 models-store.json。pi 注册表写入的未配置目录折叠在页尾。</p></div></div>
    {form ? <div className="provider-form-shell">
      <div className="provider-form-head"><div><h2>{form.mode === "add" ? "添加模型供应商" : `编辑供应商 · ${form.name}`}</h2><p>{form.mode === "add" ? "配置一个自定义 API 端点和初始模型。" : "改地址/格式后模型目录保留；可增删模型或改上下文与输出。"}</p></div><button aria-label="关闭" onClick={closeForm}>×</button></div>
      <div className="provider-form-body">
        <label><span>名称（供应商 ID）</span><input placeholder="如：zhipu-glm" value={form.name} disabled={form.mode === "edit"} title={form.mode === "edit" ? "名称是供应商身份，不可改；如需换名请新建" : undefined} onChange={(e) => patchForm({ name: e.target.value })}/></label>
        <label><span>Base URL</span><input placeholder="https://api.example.com/v1" value={form.url} onChange={(e) => patchForm({ url: e.target.value })}/></label>
        <label><span>API Key</span><input type="password" placeholder={form.mode === "add" ? "输入 API Key" : "不填 = 保持现有 Key 不变"} value={form.key} onChange={(e) => patchForm({ key: e.target.value })}/></label>
        <label><span>API 格式</span><select value={form.api} onChange={(e) => patchForm({ api: e.target.value as Provider["api"], ...(form.mode === "add" ? { models: [] } : {}) })}><option value="anthropic-messages">Anthropic Messages (/v1/messages)</option><option value="openai-completions">Chat Completions (/chat/completions)</option><option value="openai-responses">Responses (/responses)</option></select></label>
        <div className="model-builder">
          <div className="model-builder-head"><div><strong>{form.mode === "add" ? "初始模型" : "模型目录"}</strong><small>{form.models.length} 个</small></div>{form.api !== "anthropic-messages" && <button onClick={discover} disabled={!form.url || !form.key || discovering} title={form.mode === "edit" && !form.key ? "现有 Key 不可读——自动获取需重新粘贴一次 Key；不填 Key 也可直接保存只改地址" : undefined}>{discovering ? "获取中…" : "自动获取模型"}</button>}</div>
          <div className="model-input"><input placeholder="输入模型 ID，如 gpt-5.6" value={modelDraft} onChange={(e) => setModelDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addManualModel(); } }}/><button onClick={addManualModel} disabled={!modelDraft.trim()}>+ 添加模型</button></div>
          <div className="model-list">{form.models.map((m) => <div className="model-row" key={m.id}><code>{m.id}</code><input className="ctx-input" type="number" placeholder="上下文 128000" value={m.contextWindow ?? ""} onChange={(e) => patchForm({ models: form.models.map((x) => x.id === m.id ? { ...x, contextWindow: Number(e.target.value) || undefined } : x) })}/><input className="ctx-input" type="number" placeholder="输出 16384" value={m.maxTokens ?? ""} onChange={(e) => patchForm({ models: form.models.map((x) => x.id === m.id ? { ...x, maxTokens: Number(e.target.value) || undefined } : x) })}/><button aria-label={`删除 ${m.id}`} onClick={() => patchForm({ models: form.models.filter((x) => x.id !== m.id) })}>×</button></div>)}{!form.models.length && <p>{form.mode === "add" ? "还没有模型。可手动添加，或从 OpenAI 兼容端点自动获取。" : "模型目录为空——保存将保留服务端现存目录，或在上方手动添加。"}</p>}</div>
        </div>
      </div>
      <div className="provider-form-foot"><p><span>i</span> {form.mode === "add" ? "添加供应商前，请至少添加一个模型。" : "Key 留空 = 保持不变；保存后新会话生效。"}</p><div><button onClick={closeForm}>取消</button><button className="primary" onClick={save} disabled={saving || (form.mode === "add" ? (!form.name.trim() || !form.url.trim() || !form.key || !form.models.length) : (!form.url.trim() || (!form.key && !(items.find((x) => x.name === form.name)?.hasKey))))}>{saving ? "保存中…" : form.mode === "add" ? "添加供应商" : "保存修改"}</button></div></div>
    </div>
    : <div className="create-bar"><button className="primary" onClick={openAdd}>+ 新增供应商</button></div>}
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
      <div className="provider-links">
        {def.defaultProvider === p.name
          ? <span className="plink disabled">当前默认</span>
          : <button className="plink" onClick={() => setDefaultProvider(p.name)}>设为默认 Provider</button>}
        <button className="plink" onClick={() => test(p.name)}>连接测试</button>
        <button className="plink" onClick={() => fetchModels(p.name)}>获取模型</button>
        <button className="plink" onClick={() => openEdit(p)}>编辑</button>
        {p.custom ? <button className="plink del" onClick={() => del(p.name)}>删除</button> : null}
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
