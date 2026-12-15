// gitlab.ts — GitLab REST API v4 轻封装（工单合并收尾专用）
// 失败分类纪律（规格 §5.2）：4xx 明确拒绝 = business（确定性失败→failed）；
// 5xx/网络异常/响应不可解析 = transport（结果未知→verify，绝不自动重发——防重批重复建 MR）。
// 凭据来自 process.env（load-env 已注入 GITLAB_BASE_URL/GITLAB_TOKEN）；fetchFn 可注入供测试。

export interface GitlabCfg { base: string; token: string; fetchFn?: typeof fetch }

export function gitlabCfgFromEnv(): GitlabCfg | null {
  const base = process.env.GITLAB_BASE_URL?.replace(/\/+$/, "");
  const token = process.env.GITLAB_TOKEN;
  if (!base || !token) return null;
  return { base, token };
}

// git remote URL → GitLab projectPath（group/repo）；非公司 host → null（越界防线：GitHub/共享 repo 会话不得提案）
const GITLAB_HOST = "git.meiguanjia.net";
export function resolveProjectPath(remoteUrl: string): string | null {
  const s = String(remoteUrl ?? "").trim().replace(/\.git$/, "");
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.hostname !== GITLAB_HOST) return null;
    const path = u.pathname.replace(/^\//, "");
    return path || null;
  } catch {
    const m = new RegExp(`^git@${GITLAB_HOST.replace(/\./g, "\\.")}:(.+)$`).exec(s);
    return m ? m[1] : null;
  }
}

export type GitResult = { ok: true; mrUrl: string; iid: number } | { ok: false; kind: "business" | "transport"; text: string }

interface RawCallResult { status: number; json: any; text: string }

async function rawCall(cfg: GitlabCfg, method: string, path: string, body?: unknown): Promise<RawCallResult> {
  const fetchFn = cfg.fetchFn ?? fetch;
  const res = await fetchFn(`${cfg.base}/api/v4/${path}`, {
    method,
    signal: AbortSignal.timeout(30000), // 终审 I3：挂起请求 30s 兜底（AbortError → transport → verify）
    headers: { "PRIVATE-TOKEN": cfg.token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 响应（5xx 网关页等）→ transport 分类在调用侧 */ }
  return { status: res.status, json, text };
}

function classify(status: number, text: string): { ok: false; kind: "business" | "transport"; text: string } {
  if (status >= 500) return { ok: false, kind: "transport", text: `GitLab HTTP ${status}（结果未知）：${text.slice(0, 200)}` };
  let msg = text.slice(0, 300);
  try { msg = JSON.parse(text)?.message ?? msg; } catch { /* 保留原文 */ }
  return { ok: false, kind: "business", text: `GitLab HTTP ${status}: ${msg}` };
}

export async function createMergeRequest(cfg: GitlabCfg, p: { projectPath: string; source: string; target: string; title: string; description?: string }): Promise<GitResult> {
  let raw: RawCallResult;
  try {
    raw = await rawCall(cfg, "POST", `projects/${encodeURIComponent(p.projectPath)}/merge_requests`,
      { source_branch: p.source, target_branch: p.target, title: p.title, ...(p.description ? { description: p.description } : {}) });
  } catch (e) {
    return { ok: false, kind: "transport", text: `网络异常：${(e as Error)?.message ?? e}` };
  }
  if (raw.status >= 400) return classify(raw.status, raw.text);
  const iid = Number(raw.json?.iid);
  if (!Number.isInteger(iid)) return { ok: false, kind: "transport", text: `建 MR 返回解析不出 iid：${raw.text.slice(0, 120)}` };
  return { ok: true, mrUrl: raw.json?.web_url ?? `${cfg.base}/${p.projectPath}/-/merge_requests/${iid}`, iid };
}

export async function mergeMergeRequest(cfg: GitlabCfg, p: { projectPath: string; iid: number }): Promise<GitResult> {
  let raw: RawCallResult;
  try {
    raw = await rawCall(cfg, "PUT", `projects/${encodeURIComponent(p.projectPath)}/merge_requests/${p.iid}/merge`, { should_remove_source_branch: false });
  } catch (e) {
    return { ok: false, kind: "transport", text: `网络异常：${(e as Error)?.message ?? e}` };
  }
  if (raw.status >= 400) return classify(raw.status, raw.text);
  return { ok: true, mrUrl: `${cfg.base}/${p.projectPath}/-/merge_requests/${p.iid}`, iid: p.iid };
}
