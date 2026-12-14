// deploy.tsx — PLAN-DEPLOY-CONFIG-UI 阶段 2「发布配置」设置分区（nav.ts 增 deploy，#/deploy 深链直达）
// 结构：notice 条（token 只写不读 / 生效无需重启 / 连接可多条）/ 连接编辑卡（v1 单条 jenkins-dev 形态：url +
// credFile + user/token 脱敏回显留空不更新 + 测试连接）/ 业务环境动态行（id+label，重复 id 前端拦截）/
// 「保存」= PUT /deploy/config（成功 toast + 重拉脱敏配置）。
// 同文件导出 FirstPublishGuide：Board.tsx deployed 闸门在项目无 publish 块时弹的首次发布引导
// （连接 + job 拉取可手输 + 环境参数值预填可改 + 「记住此项目的发布目标」），确认后 advance 带 publish 块一次完成。
// 数据通道走 ../api 的 api<T>()（自动 Bearer）；后端端点见 src/routes/deploy.ts（阶段 1 已上线）。
// 安全纪律：token/user 输入框永不回显真值（type=password + 占位符只有「已配置」形态）；真值只在凭据文件里。
import { useEffect, useState } from "react";
import { api } from "../api";
import "./deploy.css";

// ---------- 类型（对齐 GET /deploy/config 的脱敏响应体：token 零返回，user 只有尾 4 位） ----------
export interface DeployConnView {
  adapter: string;
  options: Record<string, unknown>; // 脱敏后（url/credFile/envParam 原样；万一手编进 options 的 token 值已是 "***"）
  hasToken: boolean;
  userMasked: string; // "***eone"；空串 = 未配置
}
export interface DeployCfgView {
  enabled: boolean;
  adapter: string | null;
  registered: boolean;
  environments: { id: string; label?: string }[];
  connections: Record<string, DeployConnView>;
}
/** 项目 publish 块（与 src/core/deploy/config.ts PublishBlock 同形状；web 侧独立声明，不跨层 import） */
export interface PublishBlock {
  connection: string;
  target: string;
  envParams?: Record<string, string>;
  params?: Record<string, string>;
}

// v1 表单编辑的连接名（规划拍板：v1 单条 jenkins-dev 形态；连接可多条——其他连接保存时原样保留）
const V1_CONN = "jenkins-dev";
const V1_ADAPTER = "jenkins";
type OnErr = (m: string, level?: any) => void;

// test-connection 错误的人话翻译（错误三分类：认证/地址/网络；原始 error 兜底展示）
function humanizeTestError(err?: string): string {
  const e = String(err ?? "");
  if (/401|403|认证|unauthorized/i.test(e)) return `认证失败（401/403）：user/token 不对，或凭据文件里缺 token——${e}`;
  if (/404/i.test(e)) return `地址或路径不对（404）：确认 Jenkins 地址（一般以 / 结尾）——${e}`;
  if (/timeout|timed?out|abort/i.test(e)) return `请求超时：服务可达但响应慢，或网络被拦——${e}`;
  if (/ECONNREFUSED|ENOTFOUND|getaddrinfo|fetch failed|网络/i.test(e)) return `连不上：地址错或服务未启动——${e}`;
  return e || "未知错误";
}

// ---------- 主面板：发布配置 ----------
export function DeployConfigPanel({ onError }: { onError: OnErr }) {
  const [loaded, setLoaded] = useState(false); // 首拉完成前不渲染表单（避免拿空配置覆盖出误保存）
  const [conn, setConn] = useState<DeployConnView | null>(null); // jenkins-dev 脱敏现值（占位符数据源）
  const [others, setOthers] = useState<Record<string, DeployConnView>>({}); // v1 表单之外已存在的连接（保存时原样保留）
  const [url, setUrl] = useState("");
  const [credFile, setCredFile] = useState("");
  const [user, setUser] = useState("");
  const [token, setToken] = useState("");
  const [extraOptions, setExtraOptions] = useState<Record<string, unknown>>({}); // envParam 等非表单键（回显保留）
  const [envs, setEnvs] = useState<{ id: string; label: string }[]>([]);
  const [adapter, setAdapter] = useState(V1_ADAPTER);
  const [test, setTest] = useState<{ busy: boolean; ok?: boolean; text?: string; bad?: boolean }>({ busy: false });
  const [saving, setSaving] = useState(false);

  // 脱敏配置重拉（首挂载 + 保存成功后）：表单 user/token 一律清空（永不回显真值）
  const refresh = () =>
    api<DeployCfgView>("/deploy/config")
      .then((d) => {
        const c = d.connections?.[V1_CONN] ?? null;
        const opts = c?.options ?? {};
        setConn(c);
        setAdapter(c?.adapter || V1_ADAPTER);
        setUrl(typeof opts.url === "string" ? opts.url : "");
        setCredFile(typeof opts.credFile === "string" ? opts.credFile : "");
        setExtraOptions(Object.fromEntries(Object.entries(opts).filter(([k]) => k !== "url" && k !== "credFile")));
        setUser(""); setToken("");
        setEnvs((d.environments ?? []).map((e) => ({ id: e.id, label: e.label ?? "" })));
        setOthers(Object.fromEntries(Object.entries(d.connections ?? {}).filter(([n]) => n !== V1_CONN)));
        setLoaded(true);
      })
      .catch((e: any) => { onError(e.message); setLoaded(true); });
  useEffect(() => { refresh(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 前端预校验：url 必填；环境 id 非空 + 唯一（后端同款规则兜底，前端拦误操作）
  const trimmedEnvs = envs.map((e) => ({ id: e.id.trim(), label: e.label.trim() }));
  const envErr = (() => {
    const empty = trimmedEnvs.find((e) => !e.id);
    if (empty) return "环境 id 不能为空";
    const dup = trimmedEnvs.find((e, i) => trimmedEnvs.findIndex((x) => x.id === e.id) !== i);
    if (dup) return `环境 id 重复：${dup.id}（id 必须唯一）`;
    return "";
  })();
  const urlErr = url.trim() ? "" : "连接 url 不能为空";
  const canSave = !urlErr && !envErr && !saving && !test.busy;

  // 测试连接（保存前临时测）：带当前表单值（user/token 只在填了才带——留空 = 用凭据文件里的现值）
  const runTest = async () => {
    if (test.busy || !url.trim()) return;
    setTest({ busy: true });
    try {
      const r = await api<{ ok: boolean; httpStatus?: number; latencyMs: number; jobCount?: number; error?: string }>(
        "/deploy/test-connection",
        { url: url.trim(), ...(credFile.trim() ? { credFile: credFile.trim() } : {}), ...(user.trim() ? { user: user.trim() } : {}), ...(token.trim() ? { token: token.trim() } : {}) },
      );
      setTest(r.ok
        ? { busy: false, ok: true, text: `连接正常${r.httpStatus ? ` · HTTP ${r.httpStatus}` : ""} · ${r.latencyMs}ms${r.jobCount !== undefined ? ` · ${r.jobCount} 个 job` : ""}` }
        : { busy: false, ok: false, bad: true, text: humanizeTestError(r.error) });
    } catch (e: any) {
      setTest({ busy: false, ok: false, bad: true, text: humanizeTestError(e.message) });
    }
  };

  // 保存 = PUT /deploy/config（全量替换 connections/environments；poll 读盘现值由后端保留）
  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      const options: Record<string, unknown> = { url: url.trim(), ...(credFile.trim() ? { credFile: credFile.trim() } : {}), ...extraOptions };
      const connections: Record<string, unknown> = { [V1_CONN]: { adapter, options } };
      // v1 表单外的既有连接原样保留（脱敏回显里 "***" 前缀的值是脱敏产物——token 键置 "***"、user 键是
      // 尾 4 位 "***xxxx"——都不回写，真值只活在凭据文件里）
      for (const [n, c] of Object.entries(others)) {
        connections[n] = { adapter: c.adapter, options: Object.fromEntries(Object.entries(c.options ?? {}).filter(([, v]) => !(typeof v === "string" && v.startsWith("***")))) };
      }
      const body: Record<string, unknown> = {
        connections,
        environments: trimmedEnvs.map((e) => (e.label ? e : { id: e.id })), // label 空则不带（与后端规范化一致）
        ...((user.trim() || token.trim()) ? { credentials: { connection: V1_CONN, ...(user.trim() ? { user: user.trim() } : {}), ...(token.trim() ? { token: token.trim() } : {}) } } : {}),
      };
      await api("/deploy/config", body, { method: "PUT" });
      onError("发布配置已保存（生效无需重启）", "info");
      refresh(); // 重拉脱敏配置：user/token 输入框清空、占位符刷新为新尾 4 位
    } catch (e: any) {
      onError(e.message);
    } finally { setSaving(false); }
  };
  const otherNames = Object.keys(others);

  return <section aria-label="发布配置">
    <div className="notice"><span>✦</span><div><b>发布配置</b>
      <p>token 只写不读：真实凭据只落凭据文件（chmod 600），界面回显只有「已配置（尾 4 位）」；配置保存即时生效，无需重启。</p>
      <p>连接可多条（第二团队另一个 Jenkins = 再加一条，结构已支持）；本页 v1 表单编辑 {V1_CONN}，其他已存连接保存时原样保留。</p>
    </div></div>
    <header className="set-head">
      <strong>发布配置</strong>
      <span className="set-hint" title="deployed 闸门首次发布引导会用到这里的连接与环境；job 清单从连接拉取">连接与环境全项目共享；保存后 deployed 闸门即可用</span>
      <div className="set-head-actions">
        <button onClick={refresh} title="重新拉取脱敏配置">刷新</button>
        <button className="primary" disabled={!canSave} onClick={save}>{saving ? "保存中…" : "保存"}</button>
      </div>
    </header>
    {!loaded ? <p className="dep-loading">加载中…</p> : <>
      <div className="list">
        <article className="row-card dep-card">
          <div className="row-body" style={{ flex: 1, minWidth: 0 }}>
            <div className="plug-head">
              <strong>{V1_CONN}</strong>
              <span className="pill" title={`适配器：${adapter}${conn ? "（已保存）" : "（首次保存将创建）"}`}>{adapter}</span>
              {conn?.hasToken ? <span className="pill ok" title="凭据文件里已有 token（界面永不回显真值）">token 已配置</span> : <span className="pill warn" title="凭据文件里没有 token：发布/测试连接会认证失败">token 未配置</span>}
              {conn?.userMasked ? <span className="pill" title="用户名尾 4 位（脱敏回显）">user {conn.userMasked}</span> : null}
            </div>
            <div className="dep-form">
              <label className="set-field">
                <span>发布后端地址（url，必填）</span>
                <input aria-label="发布后端地址" value={url} placeholder="https://jenkins.example.com/" onChange={(e) => setUrl(e.target.value)} />
              </label>
              <label className="set-field">
                <span>凭据文件路径（可选；缺省 ~/.config/{V1_CONN}.conf，KEY=VALUE）</span>
                <input aria-label="凭据文件路径" value={credFile} placeholder="~/.config/jenkins-dev.conf" onChange={(e) => setCredFile(e.target.value)} />
              </label>
              <div className="dep-cred-grid">
                <label className="set-field">
                  <span>用户名（留空不更新）</span>
                  <input aria-label="用户名" value={user} autoComplete="off" placeholder={conn?.userMasked ? `已配置（尾 4 位 ${conn.userMasked}）` : ""} onChange={(e) => setUser(e.target.value)} />
                </label>
                <label className="set-field">
                  <span>token（留空不更新；只写不读）</span>
                  <input aria-label="token" type="password" value={token} autoComplete="new-password" placeholder={conn?.hasToken ? "已配置（尾 4 位）留空不更新" : ""} onChange={(e) => setToken(e.target.value)} />
                </label>
              </div>
              <div className="dep-test-row">
                <button disabled={test.busy || !url.trim()} title="用当前表单值真实调一次发布后端（保存前测试）" onClick={runTest}>{test.busy ? "测试中…" : "测试连接"}</button>
                {test.ok && <span className="dep-test-result ok" role="status">{test.text}</span>}
                {test.ok === false && <span className="dep-test-result bad" role="alert">{test.text}</span>}
              </div>
              {urlErr && <p className="pin-error" role="alert">{urlErr}</p>}
            </div>
          </div>
        </article>
        <article className="row-card dep-card">
          <div className="row-body" style={{ flex: 1, minWidth: 0 }}>
            <div className="plug-head">
              <strong>业务环境</strong>
              <span className="set-hint" title="id 是 deployed 闸门选择与项目 publish.envParams 翻译表的键；label 是界面显示名">id 唯一且非空；label 给人看（如「测试环境」）</span>
            </div>
            {envs.map((e, i) => <div className="dep-env-row" key={i}>
              <input aria-label={`环境 ${i + 1} id`} value={e.id} placeholder="id（如 test）" onChange={(ev) => setEnvs((xs) => xs.map((x, j) => (j === i ? { ...x, id: ev.target.value } : x)))} />
              <input aria-label={`环境 ${i + 1} 显示名`} value={e.label} placeholder="显示名（如 测试环境）" onChange={(ev) => setEnvs((xs) => xs.map((x, j) => (j === i ? { ...x, label: ev.target.value } : x)))} />
              <button className="danger-btn" aria-label={`删除环境 ${e.id || i + 1}`} title="删除该环境行（保存后生效）" onClick={() => setEnvs((xs) => xs.filter((_, j) => j !== i))}>删除</button>
            </div>)}
            {!envs.length && <p className="dep-none">还没有环境——deployed 闸门将不选环境直接确认；点「+ 添加环境」配置业务环境。</p>}
            <div className="dep-env-add"><button onClick={() => setEnvs((xs) => [...xs, { id: "", label: "" }])}>+ 添加环境</button></div>
            {envErr && <p className="pin-error" role="alert">{envErr}</p>}
          </div>
        </article>
      </div>
      {otherNames.length > 0 && <p className="dep-others" title={`保存时这些连接原样保留：${otherNames.join("、")}`}>其他已存连接（保存时原样保留）：{otherNames.join("、")}</p>}
    </>}
  </section>;
}

// ---------- 首次发布引导（Board.tsx deployed 闸门：项目无 publish 块时弹） ----------
// resolve({publish?, environment?}) | resolve(null)：null = 取消（连闸门都不过）；{} = 只过闸门不发布；
// 带 publish = 落盘 + 触发一次完成（kernel 校验 connection 存在/target 非空，前端校验只是体验）。
export function FirstPublishGuide({ ticketId, config, onResolve, onClose }: {
  ticketId: string;
  config: DeployCfgView;
  onResolve: (r: { publish?: PublishBlock; environment?: string } | null) => void;
  onClose: () => void;
}) {
  const connNames = Object.keys(config.connections ?? {});
  const [connName, setConnName] = useState(() => (connNames.includes(V1_CONN) ? V1_CONN : connNames[0] ?? ""));
  const [target, setTarget] = useState("");
  const [jobs, setJobs] = useState<string[]>([]);
  const [jobsHint, setJobsHint] = useState(""); // 拉取失败/不支持时的人话（job 可手输不阻断）
  const envs = config.environments ?? [];
  const [env, setEnv] = useState(() => envs[0]?.id ?? "");
  const [envParams, setEnvParams] = useState<Record<string, string>>(() => Object.fromEntries(envs.map((e) => [e.id, e.id]))); // 预填 = id（运行时翻译的兜底语义同款），可改
  const [remember, setRemember] = useState(true);

  // 拉取该连接的 job 清单（失败/适配器不支持 → 提示 + 手输，不阻断引导）
  useEffect(() => {
    if (!connName) { setJobs([]); setJobsHint(""); return; }
    let alive = true;
    setJobsHint("");
    api<{ ok: boolean; jobs?: string[]; error?: string }>(`/deploy/jobs?connection=${encodeURIComponent(connName)}`)
      .then((d) => { if (alive) setJobs(d.jobs ?? []); })
      .catch((e: any) => { if (alive) { setJobs([]); setJobsHint(String(e?.message ?? e)); } });
    return () => { alive = false; };
  }, [connName]);

  const targetErr = target.trim() ? "" : "job 名不能为空（下拉选择或手输）";
  // envParams 去空串（后端拒收空串参数值）；无环境 → 不带 envParams（翻译表缺省时行为不劣化）
  const pickedParams = Object.fromEntries(envs.map((e) => [e.id, (envParams[e.id] ?? "").trim()]).filter(([, v]) => v));
  const publish: PublishBlock = { connection: connName, target: target.trim(), ...(Object.keys(pickedParams).length ? { envParams: pickedParams } : {}) };
  const canConfirm = !!connName && !targetErr && (!envs.length || !!env);
  const confirm = () => {
    if (!canConfirm) return;
    onResolve(remember ? { publish, environment: env || undefined } : {});
    onClose();
  };

  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) { onResolve(null); onClose(); } }}>
    <div className="modal pin-modal dep-guide" role="dialog" aria-label={`首次发布引导 ${ticketId}`}>
      <div className="modal-head"><strong>该项目首次发布 · {ticketId}</strong><button className="modal-x" aria-label="关闭" onClick={() => { onResolve(null); onClose(); }}>×</button></div>
      <p className="dep-guide-note">发布目标还没配置过：选一次 job 并记住，之后这张票所在项目的发布走既有配置直选环境。确认后立即触发发布并回读状态。</p>
      <div className="dep-guide-grid">
        <label className="set-field">
          <span>发布连接{connNames.length > 1 ? `（已存 ${connNames.length} 条）` : "（当前唯一）"}</span>
          {connNames.length > 1
            ? <select aria-label="发布连接" value={connName} onChange={(e) => setConnName(e.target.value)}>{connNames.map((n) => <option key={n} value={n}>{n}</option>)}</select>
            : <input aria-label="发布连接" value={connName} readOnly />}
        </label>
        <label className="set-field">
          <span>发布目标（job，可下拉选可手输）</span>
          <input aria-label="发布目标 job" list="dep-jobs" value={target} placeholder={jobs.length ? `从 ${jobs.length} 个 job 里选，或直接输入` : "输入 job 名"} onChange={(e) => setTarget(e.target.value)} />
          <datalist id="dep-jobs">{jobs.map((j) => <option key={j} value={j} />)}</datalist>
        </label>
        {jobsHint && <p className="dep-jobs-hint" role="status">job 清单拉取失败（可手输）：{jobsHint}</p>}
        {envs.length > 0 && <label className="set-field">
          <span>本次发布到哪个环境？</span>
          <select aria-label="本次发布环境" value={env} onChange={(e) => setEnv(e.target.value)}>
            {envs.map((e) => <option key={e.id} value={e.id}>{e.label ?? e.id}</option>)}
          </select>
        </label>}
        {envs.length > 0 && <>
          <span className="dep-map-head">环境 → 参数值翻译表（记住后各环境直选；参数值是发布后端认的值，可改）</span>
          {envs.map((e) => <div className="dep-map-row" key={e.id}>
            <code title={`业务环境 id：${e.id}`}>{e.label ?? e.id}</code>
            <input aria-label={`${e.label ?? e.id} 参数值`} value={envParams[e.id] ?? ""} placeholder="发布后端的参数值" onChange={(ev) => setEnvParams((p) => ({ ...p, [e.id]: ev.target.value }))} />
          </div>)}
        </>}
        <label className="dep-remember">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          记住此项目的发布目标（写入项目 workspace.json；取消勾选 = 本次只通过闸门不发布）
        </label>
        {targetErr && <p className="pin-error" role="alert">{targetErr}</p>}
      </div>
      <div className="confirm-btns" style={{ marginTop: 10 }}>
        <button className="confirm-cancel" onClick={() => { onResolve(null); onClose(); }}>取消</button>
        <button className="confirm-ok" disabled={!canConfirm} title={remember ? `连接 ${connName} · job ${target.trim() || "…"}${env ? ` · 环境 ${env}` : ""}：确认后落盘发布目标并立即触发` : "只通过 deployed 闸门，不触发发布"} onClick={confirm}>
          {remember ? "确认发布并记住" : "仅通过闸门（不发布）"}
        </button>
      </div>
    </div>
  </div>;
}
