// api.ts — kernel HTTP 通道。TEAM-DEPLOY A1：所有请求带 Authorization: Bearer <token>（SSE 走 ?token=，
// 见 lib/sse）；401 全局拦截 → 派发 pi:unauthorized 事件（App 监听切登录页）；TEAM_PI_AUTH=off 时
// 服务端永不 401，本文件行为不变（无 token 不加头）。
import { authToken, UNAUTHORIZED_EVENT } from "./stores/auth";

export const base = import.meta.env.DEV ? "/api" : "";

type ApiOpts = { method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" };

export async function api<T>(path: string, body?: unknown, opts?: ApiOpts): Promise<T> {
  const headers: Record<string, string> = authHeaders();
  const method = opts?.method ?? (body === undefined ? "GET" : "POST");
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(base + path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await r.json().catch(() => ({ error: r.statusText }));
  if (!r.ok) {
    if (r.status === 401) window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT)); // A1：全局拦截（登录请求自身 401 也会派发，App 已在登录页时无害）
    const err = new Error(data.error ?? `HTTP ${r.status}`) as Error & { status?: number; body?: unknown }; err.status = r.status; err.body = data; throw err; // body：非 2xx 时保留完整响应载荷（知识库索引 409 冲突提示需要 current/diff）
  }
  return data as T;
}

/** 鉴权头（token 缺省时不加）；给绕过 api() 的原生 fetch 调用点（DELETE/PUT 流式等）复用，保证全请求带 token */
export function authHeaders(): Record<string, string> {
  const h: Record<string, string> = {};
  const token = authToken();
  if (token) h.authorization = `Bearer ${token}`;
  return h;
}
