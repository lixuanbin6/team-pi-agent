// v8-P2 自 panels.tsx 拆出：mcp + ApiTestCard
import { useEffect, useMemo, useRef, useState } from "react";
import { api, base } from "../api";
import type { Mcp, Provider, Role, Task } from "../ui";
import { uiConfirm, uiPrompt, uiPick } from "../ui";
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
export function McpPanel({ onError }: { onError: (e: string) => void }) {
  const [items, setItems] = useState<Mcp[]>([]); const [status, setStatus] = useState<Record<string, string>>({});
  const [toggling, setToggling] = useState<Record<string, true>>({}); // 第二批任务3：开关请求进行中（防连点）
  const refresh = () => api<Mcp[]>("/mcp").then(setItems).catch((e) => onError(e.message)); useEffect(() => { refresh(); }, []);
  // 第二批任务3：开关乐观更新——点击立即变，失败回滚（以服务端为准）并 toast
  const toggle = (m: Mcp) => {
    if (toggling[m.name]) return;
    const next = !m.enabled;
    setItems((xs) => xs.map((x) => (x.name === m.name ? { ...x, enabled: next } : x)));
    setToggling((s) => ({ ...s, [m.name]: true }));
    api("/mcp/toggle", { name: m.name, enabled: next })
      .then(() => refresh())
      .catch((e: any) => { onError(`${m.name} 切换失败：${e.message}（已回滚）`); return refresh(); })
      .finally(() => setToggling((s) => { const { [m.name]: _drop, ...rest } = s; return rest; }));
  };
  const test = async (m: Mcp) => { setStatus((s) => ({ ...s, [m.name]: "测试中…" })); try { const r = await api<{ ok: boolean; message: string }>("/mcp/test", { name: m.name }); setStatus((s) => ({ ...s, [m.name]: `${r.ok ? "✓" : "✕"} ${r.message}` })); } catch (e: any) { setStatus((s) => ({ ...s, [m.name]: `! ${e.message}` })); } };
  // 治理批次2（F2-6）：重载会话——.env 修好后免重启生效；全局重载，返回重建的会话数
  const [reloading, setReloading] = useState<Record<string, true>>({});
  const reloadSessions = async (m: Mcp) => {
    if (reloading[m.name]) return;
    setReloading((s) => ({ ...s, [m.name]: true }));
    try { const r = await api<{ reloadedSessions: number }>("/mcp/reload", {}); setStatus((s) => ({ ...s, [m.name]: `✓ 已重载 ${r.reloadedSessions} 个会话` })); }
    catch (e: any) { setStatus((s) => ({ ...s, [m.name]: `! ${e.message}` })); }
    finally { setReloading((s) => { const { [m.name]: _drop, ...rest } = s; return rest; }); }
  };
  return <section className="page"><div className="notice"><span>◇</span><div><b>项目级 MCP</b><p>启停会销毁旧会话；新会话按当前工作区的 workspace.json 加载 enabled connector。</p></div></div><ApiTestCard onError={onError}/><div className="list">{items.map((m) => <article className="row-card" key={m.name}><button className={m.enabled ? "switch on" : "switch"} disabled={!!toggling[m.name]} onClick={() => toggle(m)} aria-label={`${m.name} 开关`}><i/></button><div className="row-body"><div><strong>{m.name}</strong><span className={m.envReady ? "pill ok" : "pill warn"}>{m.envReady ? "凭据就绪" : `缺 ${m.env}`}</span></div><code>{m.path}</code><p>{status[m.name] ?? (m.enabled ? "已启用" : "已停用")}</p>
{!m.envReady && m.env && <p className="env-hint">在 ~/.pi/workspaces/.env 添加：<code>{m.env}=&lt;你的token&gt;</code> 保存后点「重载会话」免重启生效</p>}</div><div className="row-actions"><button onClick={() => test(m)}>连接测试</button><button onClick={() => reloadSessions(m)} disabled={!!reloading[m.name]}>{reloading[m.name] ? "重载中…" : "重载会话"}</button></div></article>)}</div></section>;
}
