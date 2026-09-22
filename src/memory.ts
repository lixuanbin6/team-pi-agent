// memory.ts — 项目级记忆（mem0 OSS server）适配器 + 配置读写
// 设计文档: docs/DESIGN-MEMORY.md。全局 memory.json 存 {url}；项目 workspace.json 存 {enabled,scope}。
// scope=项目 name（workspace.json 已有），读写都从 memScope() 单点解析，kernel 其他代码不感知。
import { readFileSync, writeFileSync } from "node:fs";

export interface MemoryGlobal { url: string }
export interface MemoryProject { enabled: boolean; scope: string }
interface WsCfg { name?: string; memory?: Partial<MemoryProject>; [k: string]: unknown }

export const readMemoryGlobal = (file: string): MemoryGlobal => {
  try { return { url: JSON.parse(readFileSync(file, "utf8")).url ?? "" }; } catch { return { url: "" }; }
};
export const writeMemoryGlobal = (file: string, url: string) => {
  const cfg = (() => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } })();
  writeFileSync(file, JSON.stringify({ ...cfg, url }, null, 2) + "\n");
};

export const readMemoryProject = (file: string): MemoryProject => {
  const m = (() => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } })().memory;
  return { enabled: m?.enabled === true, scope: typeof m?.scope === "string" ? m.scope : "" };
};
export function writeMemoryProject(file: string, p: MemoryProject) {
  const cfg = (() => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } })();
  cfg.memory = { enabled: p.enabled, scope: p.scope };
  writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
}

// scope 唯一解析入口：留空=项目 name
export const memScope = (cfg: WsCfg) => cfg.memory?.scope?.trim() || cfg.name || "";

export interface MemCfg { url: string; enabled: boolean; scope: string }
export const memCfgOf = (globalFile: string, wsFile: string): MemCfg | null => {
  const g = readMemoryGlobal(globalFile);
  if (!g.url) return null; // 全局未配 → 整体禁用，静默
  const p = readMemoryProject(wsFile);
  if (!p.enabled) return null;
  const ws = (() => { try { return JSON.parse(readFileSync(wsFile, "utf8")); } catch { return {}; } })();
  const scope = memScope(ws);
  if (!scope) return null;
  return { url: g.url.replace(/\/+$/, ""), enabled: true, scope };
};

// 写入信号门禁：用户消息含明确记忆意图才写（门禁在代码，不在 prompt）
export const MEM_RECALL_RE = /记住|以后(都|别|请)|别再|下次(注意|记得)|纠正|注意[:：]|约定[:：]/;
export const shouldRemember = (userText: string) => MEM_RECALL_RE.test(userText);

const mem0 = (url: string, path: string, method: string, body?: unknown, timeoutMs = 3000) =>
  fetch(`${url}${path}`, {
    method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  }).then((r) => { if (!r.ok) throw new Error(`mem0 ${r.status}`); return r.json().catch(() => ({})); });

// mem0 OSS REST server 契约（无 /v1 /v2 前缀）：POST /search、POST /memories、GET /memories、DELETE /memories/{id}
// 官方文档 https://docs.mem0.ai/open-source/features/rest-api；server 路由有差异只改这 4 个函数
export async function memSearch(cfg: MemCfg, query: string, limit = 6): Promise<{ id: string; memory: string }[]> {
  const r = await mem0(cfg.url, "/search", "POST", { query, filters: { user_id: cfg.scope }, limit });
  return (r?.results ?? []).map((x: any) => ({ id: String(x.id), memory: String(x.memory ?? "").slice(0, 200) }));
}
// 全量列表（UI 查看/清理）：GET /memories?user_id=<scope>；带回溯源（ticket/时间）供详情展示
export async function memList(cfg: MemCfg, limit = 500): Promise<MemItem[]> {
  const r = await mem0(cfg.url, `/memories?user_id=${encodeURIComponent(cfg.scope)}&limit=${limit}`, "GET");
  return (Array.isArray(r) ? r : r?.results ?? []).map((x: any) => ({
    id: String(x.id),
    memory: String(x.memory ?? x.data ?? "").slice(0, 300),
    ticket: x.metadata?.ticket || "",
    attributedTo: x.attributed_to || "",
    createdAt: x.created_at || "",
  }));
}
export interface MemItem { id: string; memory: string; ticket?: string; attributedTo?: string; createdAt?: string }
export async function memAdd(cfg: MemCfg, userText: string, replyText: string, ticket?: string) {
  // ponytail: add 走 LLM 抽取，实测 ~10s；3s 会把真实写入全掐死
  const messages: { role: string; content: string }[] = [{ role: "user", content: userText }];
  if (replyText) messages.push({ role: "assistant", content: replyText.slice(0, 2000) });
  await mem0(cfg.url, "/memories", "POST", {
    messages, user_id: cfg.scope, metadata: { ticket: ticket ?? "", at: new Date().toISOString() },
  }, 30_000);
}
export async function memDelete(cfg: MemCfg, id: string) {
  await mem0(cfg.url, `/memories/${encodeURIComponent(id)}`, "DELETE");
}

