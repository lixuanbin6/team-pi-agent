// jenkins.ts — 首个 DeployAdapter 实现（Jenkins REST API）。**平台专名只允许出现在本文件内**
//
// 编排层（adapter.ts / config.ts / flow.ts）与看板一律不认 Jenkins；换发布后端 = 新写一个适配器。
// 实现经验来自既有 skill（~/.pi/agent/skills/jenkins-publish/SKILL.md 及其 jenkins.sh），要点：
//   1. 触发走 POST job/<job>/buildWithParameters（参数化 job 用 -data-urlencode 等价的表单编码）；
//      无参数 job 才走 POST job/<job>/build —— 这里统一用 buildWithParameters（有参数时），无参数走 build。
//   2. 实例开启 CSRF 保护，须先取 crumb 并带 crumbRequestField: crumb 头；字段名/层级两种形态都要认
//      （crumbRequestField 顶层 或 crumbFieldName 嵌 data —— 踩坑记录 2）。
//   3. 触发成功返回 201/200 + Location: <queue item URL>；构建号要轮询该 queue item 的 executable.number
//      （jenkins.sh 里 90 次 × 2s）。分配前排队、分配后 queue item 会过期——过期即无法回溯构建号（见 status）。
//   4. 状态回读 = GET job/<job>/<num>/api/json → { building, result }：
//      building=true → running；building=false 且 result=SUCCESS → success；其余 result → failure。
//
// 凭据：**不硬编码、不落配置**。解析顺序：环境变量（JENKINS_URL/USER/TOKEN，可经 options 改名）
//   ← 凭据文件（KEY=VALUE，缺省 ~/.config/jenkins-dev.conf，与 skill 同一份，可经 options.credFile 指定）。
//   配置里只写「引用」（url / envParam / credFile / *Env），绝不写令牌。
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { maskUserTail } from "./mask";
import { resolveJenkinsCreds } from "../secret-resolver";
import { registerDeployAdapter, type DeployAdapter, type DeployRequest, type DeployHandle, type DeployStatus } from "./adapter";

const DEFAULT_CONF_FILE = "~/.config/jenkins-dev.conf"; // 与 jenkins-publish skill 共用同一份凭据（git 外，chmod 600）

export interface JenkinsCreds { url: string; user: string; token: string }
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface JenkinsAdapterOpts {
  fetchImpl?: FetchLike;          // 单测注入（默认全局 fetch，不发真实 HTTP 的测试必须注入）
  creds?: Partial<JenkinsCreds>;  // 单测注入（缺省走 env/凭据文件）
  confFile?: string;              // 凭据文件路径（覆盖 options.credFile）
  readFile?: (p: string) => string; // 凭据文件读（单测注入，不碰真实 ~/.config）
  home?: string;                  // HOME 展开（单测注入）
  sleep?: (ms: number) => Promise<void>;
  queueWaitMs?: number;           // 触发后等「构建号」分配的总窗口（默认 30s）
  queuePollMs?: number;           // 等待轮询间隔（默认 2s）
  requestTimeoutMs?: number;      // 单次 HTTP 超时（默认 15s）
}

// ---------- 纯函数：凭据文件 / URL / 请求 / 响应解析（全部可单测，不发网络） ----------

/** 解析 KEY=VALUE 凭据文件（与 jenkins.sh 的 `. conf` 同格式）：忽略注释/空行/export 前缀与成对引号 */
export function parseCredConf(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(s);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** KEY=VALUE 序列化（parseCredConf 的逆操作，与 skill 共用的文件格式）：按记录键序输出 */
export function serializeCredConf(rec: Record<string, string>): string {
  return `${Object.entries(rec).map(([k, v]) => `${k}=${v}`).join("\n")}\n`;
}

/** 凭据文件路径解析：~ 展开到 HOME（与 resolveCreds 同规则；raw 空 = 缺省凭据文件） */
export function expandConfPath(raw?: string, home: string = process.env.HOME ?? ""): string {
  const p = String(raw ?? "").trim() || DEFAULT_CONF_FILE;
  return p.startsWith("~") ? `${home}${p.slice(1)}` : p;
}

/** 目标标识 → 路径片段（支持 folder 层级 a/b → a/job/b；每段 encodeURIComponent，防注入/空格） */
export function jobPath(targetId: string): string {
  return String(targetId ?? "").split("/").filter(Boolean).map(encodeURIComponent).join("/job/");
}

const trimSlash = (u: string) => String(u ?? "").replace(/\/+$/, "");
const apiJson = (u: string) => `${trimSlash(u)}/api/json`;

/** 发布标识：`<targetId>#<构建号>` 或 `<targetId>#queue:<队列项 id>`（不可解析 → null） */
export function buildDeployId(targetId: string, ref: string): string {
  return `${targetId}#${ref}`;
}
export function parseDeployId(deployId: string): { targetId: string; ref: string } | null {
  const s = String(deployId ?? "");
  const i = s.lastIndexOf("#");
  if (i <= 0 || i === s.length - 1) return null;
  return { targetId: s.slice(0, i), ref: s.slice(i + 1) };
}

/** crumb 解析：两种字段名/层级形态都认（踩坑记录 2）——取不到时返回 null（实例未开 CSRF 保护） */
export function parseCrumb(json: unknown): { field: string; value: string } | null {
  const top = (json ?? {}) as Record<string, unknown>;
  const nested = (top.data ?? {}) as Record<string, unknown>;
  const value = String(top.crumb ?? nested.crumb ?? "");
  if (!value) return null;
  const field = String(top.crumbRequestField ?? top.crumbFieldName ?? nested.crumbFieldName ?? nested.crumbRequestField ?? "Jenkins-Crumb");
  return { field, value };
}

export interface TriggerPlan { url: string; params: Record<string, string>; headers: Record<string, string> }

/** 构造触发请求（纯函数）：URL / 表单参数（含人工选的环境参数）/ 头（Basic 认证 + crumb）。
 *  参数名冲突时：人工选的环境 > 目标固定参数（人拍板优先于配置缺省）。 */
export function planTrigger(o: {
  baseUrl: string; targetId: string; params?: Record<string, string>; environment?: string;
  envParam?: string; crumb?: { field: string; value: string } | null; user?: string; token?: string;
}): TriggerPlan {
  const base = trimSlash(o.baseUrl);
  const params: Record<string, string> = { ...(o.params ?? {}) };
  const envParam = String(o.envParam ?? "env").trim() || "env";
  if (o.environment) params[envParam] = o.environment;
  const hasParams = Object.keys(params).length > 0;
  const url = `${base}/job/${jobPath(o.targetId)}/${hasParams ? "buildWithParameters" : "build"}`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (o.user || o.token) headers.authorization = `Basic ${btoa(`${o.user ?? ""}:${o.token ?? ""}`)}`;
  if (o.crumb?.field && o.crumb.value) headers[o.crumb.field] = o.crumb.value;
  if (hasParams) headers["content-type"] = "application/x-www-form-urlencoded";
  return { url, params, headers };
}

/** 触发响应的 Location（= 队列项 URL）；HTTP 头名大小写不敏感，缺失返回空串 */
export function parseQueueLocation(res: { headers?: { get?: (k: string) => string | null } }): string {
  return String(res?.headers?.get?.("location") ?? "").trim();
}

/** 队列项响应 → 构建号/排队原因/取消标记（executable.number 是构建号，缺失 = 仍在队列） */
export function normalizeQueueItem(json: unknown): { buildNumber?: number; url?: string; why?: string; cancelled?: boolean } {
  const d = (json ?? {}) as Record<string, any>;
  const ex = d.executable ?? {};
  const n = Number(ex.number ?? 0);
  return {
    ...(Number.isFinite(n) && n > 0 ? { buildNumber: n } : {}),
    ...(ex.url ? { url: String(ex.url) } : {}),
    ...(d.why ? { why: String(d.why) } : {}),
    ...(d.cancelled ? { cancelled: true } : {}),
  };
}

/** 构建状态响应 → DeployStatus（building/result 是 Jenkins 的契约字段，映射只发生在本文件内） */
export function normalizeBuildStatus(json: unknown): DeployStatus {
  const d = (json ?? {}) as Record<string, any>;
  const url = d.url ? String(d.url) : undefined;
  if (d.building === true) return { state: "running", detail: d.result ? `构建中（${d.result}）` : "构建中", ...(url ? { url } : {}) };
  const result = String(d.result ?? "").toUpperCase();
  if (result === "SUCCESS") return { state: "success", detail: "构建成功", ...(url ? { url } : {}) };
  if (result) return { state: "failure", detail: `构建结果 ${result}`, ...(url ? { url } : {}) };
  // building=false 且无 result：既没在跑也没有结论（被中止/尚未开始/查询错位）——如实 unknown
  return { state: "unknown", detail: "无构建结果（可能未开始或已中止）", ...(url ? { url } : {}) };
}

// ---------- 凭据解析（环境变量 → 凭据文件；不抛错，缺项交给调用方报明确原因） ----------

export function resolveCreds(opts: {
  options?: Record<string, unknown>; confFile?: string; override?: Partial<JenkinsCreds>;
  readFile?: (p: string) => string; home?: string;
} = {}): { creds: JenkinsCreds; missing: string[]; source: string } {
  const o = opts.options ?? {};
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const urlEnv = str(o.urlEnv) || "JENKINS_URL";
  const userEnv = str(o.userEnv) || "JENKINS_USER";
  const tokenEnv = str(o.tokenEnv) || "JENKINS_TOKEN";
  const confRaw = str(opts.confFile) || str(o.credFile) || DEFAULT_CONF_FILE;
  const home = opts.home ?? process.env.HOME ?? "";
  const confPath = confRaw.startsWith("~") ? `${home}${confRaw.slice(1)}` : confRaw;
  let file: Record<string, string> = {};
  try { file = parseCredConf((opts.readFile ?? ((p: string) => readFileSync(p, "utf8")))(confPath)); }
  catch { /* 凭据文件缺失 → 只靠环境变量（不抛错：缺哪个由 missing 如实报出） */ }
  // 解析顺序：注入（单测）→ options 显式 url → 凭据保险箱（D-2 团队设置）→ 环境变量 → 凭据文件
  // （secrets 失败/未配置时静默落到 env——迁移期双轨，删除 env 路径要等保险箱验收后）
  let jenkinsSecrets: { url: string | null; user: string | null; token: string | null } = { url: null, user: null, token: null };
  try {
    const s = resolveJenkinsCreds();
    jenkinsSecrets = { url: s.url, user: s.user, token: s.token };
  } catch { /* 保险箱未就绪（无用户库）→ 走 env */ }
  const creds: JenkinsCreds = {
    url: str(opts.override?.url) || str(o.url) || jenkinsSecrets.url || str(process.env[urlEnv]) || str(file[urlEnv]) || str(file.url),
    user: str(opts.override?.user) || str(process.env[userEnv]) || jenkinsSecrets.user || str(file[userEnv]) || str(file.user),
    token: str(opts.override?.token) || str(process.env[tokenEnv]) || jenkinsSecrets.token || str(file[tokenEnv]) || str(file.token),
  };
  const missing = [creds.url ? "" : "url", creds.user ? "" : "user", creds.token ? "" : "token"].filter(Boolean);
  const source = str(opts.override?.token) ? "注入" : str(process.env[tokenEnv]) ? `环境变量 ${tokenEnv}` : str(o.credFile) || confPath;
  return { creds, missing, source };
}

// ---------- 凭据文件合并写（PUT /deploy/config 的 credentials 分支；600 权限，保留无关键） ----------

export interface CredFilePatch { url?: string; user?: string; token?: string }

/**
 * 凭据文件合并写：只更新 JENKINS_URL/JENKINS_USER/JENKINS_TOKEN 三键（patch 里非空的才写），
 * 其余键原样保留（skill 与别的工具可能共用同一份文件）。不存在则创建。
 * 权限硬要求：600（chmodSync 每次都执行——已存在的旧文件可能是 644，也要收紧）。
 * 值里若含换行/井号会被截断处理——凭据值出现这类字符时由调用方在人话报错里提示改用环境变量。
 */
export function mergeCredFile(opts: {
  path?: string; patch: CredFilePatch;
  readFile?: (p: string) => string; writeFile?: (p: string, s: string, mode?: number) => void; chmod?: (p: string, mode: number) => void; home?: string;
  urlEnv?: string; userEnv?: string; tokenEnv?: string;
}): { path: string; created: boolean; updatedKeys: string[] } {
  const path = expandConfPath(opts.path, opts.home);
  const urlEnv = opts.urlEnv ?? "JENKINS_URL";
  const userEnv = opts.userEnv ?? "JENKINS_USER";
  const tokenEnv = opts.tokenEnv ?? "JENKINS_TOKEN";
  for (const [k, v] of [[urlEnv, opts.patch.url], [userEnv, opts.patch.user], [tokenEnv, opts.patch.token]] as const) {
    if (typeof v === "string" && /[\n#]/.test(v)) throw new Error(`凭据 ${k} 含换行或井号，无法安全写入 KEY=VALUE 凭据文件——请改用不含这些字符的值或用环境变量注入`);
  }
  const read = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const existed = (() => { try { read(path); return true; } catch { return false; } })();
  const prev = existed ? parseCredConf(read(path)) : {};
  const next: Record<string, string> = { ...prev }; // 合并语义：先整体继承，再按键覆盖
  const updatedKeys: string[] = [];
  const put = (key: string, value?: string) => {
    if (typeof value !== "string" || !value.trim()) return; // 空/缺省 = 不动这一键（保留盘上原值）
    next[key] = value.trim();
    updatedKeys.push(key);
  };
  put(urlEnv, opts.patch.url);
  put(userEnv, opts.patch.user);
  put(tokenEnv, opts.patch.token);
  const write = opts.writeFile ?? ((p: string, s: string) => writeFileSync(p, s, { mode: 0o600 }));
  const chmod = opts.chmod ?? ((p: string, mode: number) => chmodSync(p, mode));
  if (!existed) mkdirSync(dirname(path), { recursive: true });
  write(path, serializeCredConf(next), 0o600);
  chmod(path, 0o600); // 已存在文件也要收紧（writeFileSync 的 mode 只在建新文件时生效）
  return { path, created: !existed, updatedKeys };
}

/** 连接凭据的脱敏摘要（GET/PUT 响应回显用）：只给 hasToken 布尔 + user 尾 4 位 + url/credFile 引用，
 *  绝不返回 user/token 明文（零 token 断言的源头就在这里——不解析出真值给上层）。 */
export function credSummary(options?: Record<string, unknown>, confFile?: string, io: {
  readFile?: (p: string) => string; home?: string;
} = {}): { url: string; credFile: string; hasToken: boolean; userMasked: string } {
  const { creds } = resolveCreds({ options, confFile, readFile: io.readFile, home: io.home });
  const credFile = String(options?.credFile ?? confFile ?? DEFAULT_CONF_FILE);
  return {
    url: String(options?.url ?? creds.url ?? ""),
    credFile,
    hasToken: Boolean(creds.token),
    userMasked: maskUserTail(creds.user),
  };
}

/** 测试连接（POST /deploy/test-connection 的实现；可带临时 url/user/token 保存前测试）：
 *  真实调 Jenkins crumbIssuer（认证+连通性一步验），再尽力拉一次 job 数量。绝不把凭据值放进错误/结果。 */
export async function testConnection(input: {
  url?: string; user?: string; token?: string;
  options?: Record<string, unknown>; confFile?: string;
  readFile?: (p: string) => string; home?: string;
  fetchImpl?: FetchLike; timeoutMs?: number;
}): Promise<{ ok: boolean; httpStatus?: number; latencyMs: number; jobCount?: number; error?: string }> {
  const t0 = Date.now();
  const fin = (r: { ok: boolean; httpStatus?: number; jobCount?: number; error?: string }) => ({ latencyMs: Date.now() - t0, ...r });
  const { creds, missing } = resolveCreds({
    options: input.options, confFile: input.confFile, readFile: input.readFile, home: input.home,
    override: { ...(input.url ? { url: input.url } : {}), ...(input.user ? { user: input.user } : {}), ...(input.token ? { token: input.token } : {}) },
  });
  if (missing.length) return fin({ ok: false, error: `凭据缺失：${missing.join("/")}（临时测试需带 url/user/token；测已保存连接则先在凭据文件或环境变量里配齐）` });
  const base = trimSlash(creds.url);
  const fetchImpl = input.fetchImpl ?? (fetch as unknown as FetchLike);
  const headers = { accept: "application/json", authorization: `Basic ${btoa(`${creds.user}:${creds.token}`)}` };
  let res: Response;
  try {
    res = await fetchImpl(`${base}/crumbIssuer/api/json`, { method: "GET", headers, signal: AbortSignal.timeout(input.timeoutMs ?? 10_000) });
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    return fin({ ok: false, error: /timeout|abort/i.test(msg) ? `连接超时（${input.timeoutMs ?? 10_000}ms）——检查地址是否可达` : `连接失败：${msg}` });
  }
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403 ? "——凭据无效或权限不足，查 user/token" : "";
    return fin({ ok: false, httpStatus: res.status, error: `Jenkins 返回 HTTP ${res.status}${hint}` });
  }
  // crumb 拿到了 = 连通 + 认证 OK；job 数量尽力而为（失败不影响结论）
  let jobCount: number | undefined;
  try {
    const jobsRes = await fetchImpl(`${base}/api/json?tree=jobs[name]`, { method: "GET", headers, signal: AbortSignal.timeout(input.timeoutMs ?? 10_000) });
    if (jobsRes.ok) { const d: any = await jobsRes.json(); if (Array.isArray(d?.jobs)) jobCount = d.jobs.length; }
  } catch { /* 尽力而为 */ }
  return fin({ ok: true, httpStatus: res.status, ...(jobCount !== undefined ? { jobCount } : {}) });
}

// ---------- 适配器本体 ----------

export class JenkinsAdapter implements DeployAdapter {
  readonly name: string;
  private opts: JenkinsAdapterOpts;
  constructor(opts: JenkinsAdapterOpts = {}, name = "jenkins") { this.opts = opts; this.name = name; }

  private get fetchImpl(): FetchLike { return this.opts.fetchImpl ?? (fetch as unknown as FetchLike); }
  private async sleep(ms: number) { return this.opts.sleep ? this.opts.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms)); }
  private timeout() { return this.opts.requestTimeoutMs ?? 15_000; }

  private creds(options?: Record<string, unknown>) {
    return resolveCreds({ options, confFile: this.opts.confFile, override: this.opts.creds, readFile: this.opts.readFile, home: this.opts.home });
  }

  private async getJson(url: string, creds: JenkinsCreds): Promise<any> {
    const r = await this.fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json", authorization: `Basic ${btoa(`${creds.user}:${creds.token}`)}` },
      signal: AbortSignal.timeout(this.timeout()),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}（${url}）`);
    return await r.json();
  }

  async deploy(req: DeployRequest): Promise<DeployHandle> {
    const { creds, missing } = this.creds(req.options);
    if (missing.length) throw new Error(`发布凭据缺失：${missing.join("/")}（环境变量或凭据文件，见 deploy.json options）`);
    const base = trimSlash(creds.url);
    // crumb 尽力而为：取不到就不带（部分实例未开 CSRF 保护）；触发 403 时错误信息会提示查凭据/参数
    let crumb: { field: string; value: string } | null = null;
    try { crumb = parseCrumb(await this.getJson(`${base}/crumbIssuer/api/json`, creds)); } catch { crumb = null; }
    const plan = planTrigger({
      baseUrl: base, targetId: req.target.id, params: req.target.params, environment: req.environment,
      envParam: String(req.options?.envParam ?? "env"), crumb, user: creds.user, token: creds.token,
    });
    const body = new URLSearchParams(plan.params).toString();
    const res = await this.fetchImpl(plan.url, {
      method: "POST", headers: plan.headers, ...(body ? { body } : {}), signal: AbortSignal.timeout(this.timeout()),
    });
    if (!res.ok) {
      const hint = res.status === 403 ? "（403：查凭据是否过期 / 参数名是否对 / crumb 是否生效——先用 params 命令核对目标参数定义）" : "";
      throw new Error(`触发失败 HTTP ${res.status}${hint}`);
    }
    const loc = parseQueueLocation(res);
    if (!loc) return { deployId: buildDeployId(req.target.id, "lastBuild") }; // 无 Location：退回「最近一次构建」（detail 里会说清）
    // 排队项 → 构建号：窗口内轮到就拿到确切构建号；仍排队则记 queue:<id>，后续 status 继续追
    const deadline = Date.now() + (this.opts.queueWaitMs ?? 30_000);
    const iv = this.opts.queuePollMs ?? 2_000;
    for (;;) {
      try {
        const item = normalizeQueueItem(await this.getJson(apiJson(loc), creds));
        if (item.buildNumber) return { deployId: buildDeployId(req.target.id, String(item.buildNumber)), ...(item.url ? { url: item.url } : {}) };
        if (item.cancelled) throw new Error("构建在队列中被取消");
      } catch (e: any) {
        if (/取消/.test(String(e?.message ?? ""))) throw e;
        // 队列项查询失败（权限/瞬时错误）不致命：继续等，到点记 queue:<id>
      }
      if (Date.now() >= deadline) break;
      await this.sleep(iv);
    }
    const qid = loc.split("/").filter(Boolean).pop() ?? "";
    return { deployId: buildDeployId(req.target.id, `queue:${qid}`), url: loc };
  }

  /** job 清单（GET /deploy/jobs?connection= 的实现）：tree=jobs[name]，10s 超时；错误三分类人话 */
  async jobs(ctx?: { options?: Record<string, unknown> }): Promise<string[]> {
    const { creds, missing } = this.creds(ctx?.options);
    if (missing.length) throw new Error(`凭据缺失：${missing.join("/")}——先在发布配置里保存 user/token，或检查凭据文件`);
    const base = trimSlash(creds.url);
    let res: Response;
    try {
      res = await this.getJson(`${base}/api/json?tree=jobs[name]`, creds) as any;
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (/HTTP 40[13]/.test(msg)) throw new Error(`凭据无效或权限不足（HTTP ${msg.match(/HTTP (40[13])/)?.[1]}）——查 user/token 是否过期`);
      if (/HTTP \d+/.test(msg)) throw new Error(`Jenkins 返回 ${msg}——检查地址与权限`);
      throw new Error(`连接失败或超时：${msg}`);
    }
    const jobs = (res as any)?.jobs;
    if (!Array.isArray(jobs)) return [];
    return jobs.map((j: any) => String(j?.name ?? "")).filter(Boolean);
  }

  async status(deployId: string, ctx?: { options?: Record<string, unknown> }): Promise<DeployStatus> {
    const parsed = parseDeployId(deployId);
    if (!parsed) return { state: "unknown", detail: `无法解析的发布标识 ${deployId}` };
    const { creds, missing } = this.creds(ctx?.options);
    if (missing.length) return { state: "unknown", detail: `发布凭据缺失：${missing.join("/")}` };
    const base = trimSlash(creds.url);
    try {
      if (parsed.ref.startsWith("queue:")) {
        const qid = parsed.ref.slice("queue:".length);
        const item = normalizeQueueItem(await this.getJson(`${base}/queue/item/${encodeURIComponent(qid)}/api/json`, creds));
        if (item.cancelled) return { state: "failure", detail: "构建在队列中被取消" };
        if (item.buildNumber) return { state: "running", detail: `已分配构建 #${item.buildNumber}`, ...(item.url ? { url: item.url } : {}) };
        return { state: "running", detail: item.why ? `排队中：${item.why}` : "排队中" };
      }
      const ref = parsed.ref === "lastBuild" ? "lastBuild" : encodeURIComponent(parsed.ref);
      return normalizeBuildStatus(await this.getJson(`${base}/job/${jobPath(parsed.targetId)}/${ref}/api/json`, creds));
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      // 队列项过期（构建早已开始）：如实 unknown + 可操作提示，不谎报成功
      if (/HTTP 404/.test(msg) && parsed.ref.startsWith("queue:")) return { state: "unknown", detail: "队列项已过期，构建号不可追溯（可在目标页面按分支/时间人工核对）" };
      return { state: "unknown", detail: `状态回读失败：${msg}` };
    }
  }
}

/** 工厂（注册表用）：默认实现，无需参数 */
export const createJenkinsAdapter = (opts?: JenkinsAdapterOpts) => new JenkinsAdapter(opts);

// 自注册（模块加载期；index.ts 只做副作用 import）——编排层无需认识任何具体实现名。
// 注册名即 deploy.json 里 adapter 的取值；同名后注册覆盖先注册（单测替身可覆盖）。
registerDeployAdapter(new JenkinsAdapter());
