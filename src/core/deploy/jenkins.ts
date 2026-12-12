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
import { readFileSync } from "node:fs";
import { registerDeployAdapter, type DeployAdapter, type DeployRequest, type DeployHandle, type DeployStatus } from "./adapter";

const DEFAULT_CONF_FILE = "~/.config/jenkins-dev.conf"; // 与 jenkins-publish skill 共用同一份凭据（git 外，chmod 600）

export interface JenkinsCreds { url: string; user: string; token: string }
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface JenkinsAdapterOpts {
  fetchImpl?: FetchLike;          // 单测注入（默认全局 fetch，不发真实 HTTP 的测试必须注入）
  creds?: Partial<JenkinsCreds>;  // 单测注入（缺省走 env/凭据文件）
  confFile?: string;              // 凭据文件路径（覆盖 options.credFile）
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
  // 解析顺序：注入（单测）→ options 显式 url → 环境变量 → 凭据文件（env 名优先，其次同名小写键）
  const creds: JenkinsCreds = {
    url: str(opts.override?.url) || str(o.url) || str(process.env[urlEnv]) || str(file[urlEnv]) || str(file.url),
    user: str(opts.override?.user) || str(process.env[userEnv]) || str(file[userEnv]) || str(file.user),
    token: str(opts.override?.token) || str(process.env[tokenEnv]) || str(file[tokenEnv]) || str(file.token),
  };
  const missing = [creds.url ? "" : "url", creds.user ? "" : "user", creds.token ? "" : "token"].filter(Boolean);
  const source = str(opts.override?.token) ? "注入" : str(process.env[tokenEnv]) ? `环境变量 ${tokenEnv}` : str(o.credFile) || confPath;
  return { creds, missing, source };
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
    return resolveCreds({ options, confFile: this.opts.confFile, override: this.opts.creds });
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
      envParam: String((req.options ?? {}).envParam ?? "env"), crumb, user: creds.user, token: creds.token,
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
