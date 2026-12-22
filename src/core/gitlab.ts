// gitlab.ts — GitLab REST API v4 轻封装（工单合并收尾专用）
// 失败分类纪律（规格 §5.2）：4xx 明确拒绝 = business（确定性失败→failed）；
// 5xx/网络异常/响应不可解析 = transport（结果未知→verify，绝不自动重发——防重批重复建 MR）。
// 凭据来自 process.env（load-env 已注入 GITLAB_BASE_URL/GITLAB_TOKEN）；fetchFn 可注入供测试。

import { resolveGitlabCfg } from "./secret-resolver";

export interface GitlabCfg { base: string; token: string; fetchFn?: typeof fetch }

export function gitlabCfgFromEnv(): GitlabCfg | null {
  // D-2 双轨：团队设置（secrets）优先 → env 兜底（迁移期兼容）
  const cfg = resolveGitlabCfg();
  if (cfg) return { base: cfg.base, token: cfg.token };
  const base = process.env.GITLAB_BASE_URL?.replace(/\/+$/, "");
  const token = process.env.GITLAB_TOKEN;
  if (!base || !token) return null;
  return { base, token };
}

// git remote URL → GitLab projectPath（group/repo）；非公司 host → null（越界防线：GitHub/共享 repo 会话不得提案）
// D-2：host 团队设置化（原硬编码退役为缺省兜底）
const GITLAB_HOST_FALLBACK = "git.meiguanjia.net";
function gitlabHost(): string {
  try { return resolveGitlabCfg()?.host || GITLAB_HOST_FALLBACK; } catch { return GITLAB_HOST_FALLBACK; }
}
export function resolveProjectPath(remoteUrl: string): string | null {
  const s = String(remoteUrl ?? "").trim().replace(/\.git$/, "");
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.hostname !== gitlabHost()) return null;
    const path = u.pathname.replace(/^\//, "");
    return path || null;
  } catch {
    const m = new RegExp(`^git@${gitlabHost().replace(/\./g, "\\.")}:(.+)$`).exec(s);
    return m ? m[1] : null;
  }
}

export type GitResult = { ok: true; mrUrl: string; iid: number } | { ok: false; kind: "business" | "transport"; text: string }

// remote URL 的最后一段 = 仓库 basename（本实例 remote URL 带 /gitlab/ 前缀但真实项目路径没有——路径解析不可靠，basename 搜索才可靠）
export function repoBasenameFromRemote(remoteUrl: string): string | null {
  const s = String(remoteUrl ?? "").trim().replace(/\.git$/, "");
  if (!s) return null;
  const seg = s.split("/").pop()?.trim();
  return seg || null;
}

// 按 basename 搜索项目并精确匹配 path_with_namespace 尾段 → 数字 id
// （本实例代理会解码 %2F：编码路径直连 404，数字 id 才是稳定主键——2026-12-15 真机验证）
export async function searchProjectId(cfg: GitlabCfg, basename: string): Promise<{ ok: true; id: number; path: string } | { ok: false; kind: "business" | "transport"; text: string }> {
  const fetchFn = cfg.fetchFn ?? fetch;
  try {
    const res = await fetchFn(`${cfg.base}/api/v4/projects?search=${encodeURIComponent(basename)}&simple=true&per_page=50`, { headers: { "PRIVATE-TOKEN": cfg.token } });
    const text = await res.text();
    if (res.status >= 400) {
      let msg = text.slice(0, 200);
      try { msg = JSON.parse(text)?.message ?? msg; } catch {}
      return { ok: false, kind: res.status >= 500 ? "transport" : "business", text: `GitLab HTTP ${res.status}: ${msg}` };
    }
    const list = JSON.parse(text) as Array<{ id: number; path_with_namespace: string }>;
    const match = list.filter((p) => p.path_with_namespace === basename || p.path_with_namespace.endsWith(`/${basename}`));
    if (match.length !== 1) return { ok: false, kind: "business", text: match.length === 0 ? `未找到项目 ${basename}` : `项目 ${basename} 匹配到多个候选，需人工确认` };
    return { ok: true, id: match[0].id, path: match[0].path_with_namespace };
  } catch (e) {
    return { ok: false, kind: "transport", text: `网络异常：${(e as Error)?.message ?? e}` };
  }
}

interface RawCallResult { status: number; json: any; text: string }

async function rawCall(cfg: GitlabCfg, method: string, path: string, body?: unknown): Promise<RawCallResult> {
  const fetchFn = cfg.fetchFn ?? fetch;
  let url = `${cfg.base}/api/v4/${path}`;
  // 重定向加固（终审：本实例 base 缺 /gitlab 前缀时 POST 被 301 降级成 GET，返回列表而非创建对象）：
  // 写方法（POST/PUT）遇 3xx 手动重发到 Location，保持方法与请求体，最多 3 跳；GET 交由 fetch 默认跟随。
  for (let hop = 0; hop < 3; hop++) {
    const res = await fetchFn(url, {
      method,
      signal: AbortSignal.timeout(30000), // 终审 I3：挂起请求 30s 兜底（AbortError → transport → verify）
      headers: { "PRIVATE-TOKEN": cfg.token, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      ...(method === "GET" ? {} : { redirect: "manual" as const }),
    });
    const isRedirect = res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308;
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应（5xx 网关页等）→ transport 分类在调用侧 */ }
    if (method === "GET" || !isRedirect) return { status: res.status, json, text };
    const location = res.headers.get("Location");
    if (!location) return { status: res.status, json, text };
    url = new URL(location, url).toString(); // 同方法同体重发
  }
  return { status: 0, json: null, text: "重定向次数过多（3 跳未稳定）" };
}

function classify(status: number, text: string): { ok: false; kind: "business" | "transport"; text: string } {
  if (status >= 500) return { ok: false, kind: "transport", text: `GitLab HTTP ${status}（结果未知）：${text.slice(0, 200)}` };
  let msg = text.slice(0, 300);
  try { msg = JSON.parse(text)?.message ?? msg; } catch { /* 保留原文 */ }
  return { ok: false, kind: "business", text: `GitLab HTTP ${status}: ${msg}` };
}

export async function createMergeRequest(cfg: GitlabCfg, p: { projectId: number; source: string; target: string; title: string; description?: string }): Promise<GitResult> {
  let raw: RawCallResult;
  try {
    raw = await rawCall(cfg, "POST", `projects/${p.projectId}/merge_requests`,
      { source_branch: p.source, target_branch: p.target, title: p.title, ...(p.description ? { description: p.description } : {}) });
  } catch (e) {
    return { ok: false, kind: "transport", text: `网络异常：${(e as Error)?.message ?? e}` };
  }
  if (raw.status >= 400) return classify(raw.status, raw.text);
  const iid = Number(raw.json?.iid);
  if (!Number.isInteger(iid)) return { ok: false, kind: "transport", text: `建 MR 返回解析不出 iid：${raw.text.slice(0, 120)}` };
  return { ok: true, mrUrl: raw.json?.web_url ?? `${cfg.base}/-/merge_requests/${iid}`, iid };
}

export async function mergeMergeRequest(cfg: GitlabCfg, p: { projectId: number; iid: number }): Promise<GitResult> {
  let raw: RawCallResult;
  try {
    raw = await rawCall(cfg, "PUT", `projects/${p.projectId}/merge_requests/${p.iid}/merge`, { should_remove_source_branch: false });
  } catch (e) {
    return { ok: false, kind: "transport", text: `网络异常：${(e as Error)?.message ?? e}` };
  }
  if (raw.status >= 400) return classify(raw.status, raw.text);
  return { ok: true, mrUrl: raw.json?.web_url ?? `${cfg.base}/-/merge_requests/${p.iid}`, iid: p.iid };
}
