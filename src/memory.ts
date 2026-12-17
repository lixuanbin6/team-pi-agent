// memory.ts — 项目级记忆（mem0 OSS server）适配器 + 配置读写
// 设计文档: docs/DESIGN-MEMORY.md。全局 memory.json 存 {url}；项目 workspace.json 存 {enabled,scope}。
// scope=项目 name（workspace.json 已有），读写都从 memScope() 单点解析，kernel 其他代码不感知。
import { readFileSync, writeFileSync } from "node:fs";
import { readAllMemoryHits, recordMemoryHits } from "./core/memory-hits";
import { ageDaysOf, rerankByWeight, weightFactor, wideFetchLimit } from "./core/memory-inject";

export interface MemoryGlobal { url: string }
export interface MemoryProject { enabled: boolean; scope: string }
interface WsCfg { name?: string; memory?: Partial<MemoryProject>; [k: string]: unknown }

export const readMemoryGlobal = (file: string): MemoryGlobal => {
  try { return { url: JSON.parse(readFileSync(file, "utf8")).url ?? "" }; } catch { return { url: "" }; }
};
export const writeMemoryGlobal = (file: string, url: string) => {
  const cfg = (() => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } })();
  writeFileSync(file, `${JSON.stringify({ ...cfg, url }, null, 2)}\n`);
};

export const readMemoryProject = (file: string): MemoryProject => {
  const m = (() => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } })().memory;
  return { enabled: m?.enabled === true, scope: typeof m?.scope === "string" ? m.scope : "" };
};
export function writeMemoryProject(file: string, p: MemoryProject) {
  const cfg = (() => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } })();
  cfg.memory = { enabled: p.enabled, scope: p.scope };
  writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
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

// G4 写入分级：纠偏（correction，一次性上下文修复） vs 约定（convention，长期有效）。
// 「不再/别再/纠正」类词 = 纠偏——这类记忆过期最快，注入时带日期提醒模型核对时效；
// 其余命中门禁的按约定存（metadata.at 已带，检索透传后每条可见日期）。
export const CORRECTION_RE = /不再|别再|不要再|纠正|以后别|下次别|说错了|不是这样|改口/;
// PLAN-MEMORY-LIFECYCLE C：三分类——纠偏（correction，180 天零召回 GC）/ 约定（convention，365 天零召回 GC）/
// 过程（episodic，带 ticket 的工单过程性事实：工单完结 30 天后可 GC）。G4 正则判定不变，episodic 只由 memAdd 的
// ticket 默认规则产生（写入门禁/纠偏词判定逻辑零改动）。
export type MemKind = "correction" | "convention" | "episodic";
export const memoryKindOf = (userText: string): MemKind => CORRECTION_RE.test(userText) ? "correction" : "convention";

// G4 注入框架：明示记忆可能过期且当前指令优先——防旧纠偏顶掉新约定（治理计划 §6）
export const MEMORY_FRAMEWORK = "以下是历史记忆，可能过期，与用户当前指令冲突时以当前指令为准";
export interface MemHit { id: string; memory: string; at?: string }

// 统一渲染：框架行 + 每条带日期（metadata.at 恢复透传后）。agent.ts 冷启动与 routes/agent.ts 每轮共用，
// 保证「带框架文字 + 日期」不会在某条注入链路里丢掉。空命中返回空串（不注入空块）。
export function renderMemoryBlock(hits: MemHit[]): string {
  if (!hits.length) return "";
  const lines = hits.map((h) => `- ${h.memory}${h.at ? `（记忆于 ${h.at.slice(0, 10)}）` : ""}`);
  return `<memory-context>\n${MEMORY_FRAMEWORK}\n${lines.join("\n")}\n</memory-context>\n\n`;
}

const mem0 = (url: string, path: string, method: string, body?: unknown, timeoutMs = 3000) =>
  fetch(`${url}${path}`, {
    method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  }).then((r) => { if (!r.ok) throw new Error(`mem0 ${r.status}`); return r.json().catch(() => ({})); });

// mem0 OSS REST server 契约（无 /v1 /v2 前缀）：POST /search、POST /memories、GET /memories、DELETE /memories/{id}
// 官方文档 https://docs.mem0.ai/open-source/features/rest-api；server 路由有差异只改这 4 个函数
// TODO-MEMORY-UPGRADE §1：注入选择处重排。宽召回 3×（封顶 30）→ finalScore = score × 召回 × 时效 重排 →
// 截取前 N（与现注入条数一致）；被选中条目 fire-and-forget 记召回（写失败只 console.error）。
// 无 sidecar/无 createdAt 时权重因子全 1，稳定排序退化为纯相似度序（向后兼容，旧调用方无感）。
// opts.record=false 供健康探测等「非召回」调用跳过计数，防探测流量污染权重。
export async function memSearch(cfg: MemCfg, query: string, limit = 6, opts: { record?: boolean } = {}): Promise<MemHit[]> {
  const r = await mem0(cfg.url, "/search", "POST", { query, filters: { user_id: cfg.scope }, limit: wideFetchLimit(limit) });
  // G4：metadata.at 恢复透传——mem0 存了写入时间但检索链路此前丢弃，注入块每条带日期靠它
  const cands: (MemHit & { score: number; createdAt?: string })[] = (r?.results ?? []).map((x: any) => ({
    id: String(x.id), memory: String(x.memory ?? "").slice(0, 200),
    at: String(x.metadata?.at ?? x.created_at ?? "") || undefined,
    score: Number(x.score) || 0, createdAt: String(x.metadata?.at ?? x.created_at ?? "") || undefined,
  }));
  const ranked = rerankByWeight<MemHit & { score: number; createdAt?: string }>(cands, readAllMemoryHits());
  const chosen = ranked.slice(0, Math.max(1, Math.floor(limit) || 6));
  if (opts.record !== false) recordMemoryHits(chosen.map((h) => h.id)); // fire-and-forget：不 await，不阻断
  return chosen.map((h) => ({ id: h.id, memory: h.memory, at: h.at })); // 对外仍 MemHit 形状（权重/分数只进内部）
}
// 全量列表（UI 查看/清理）：GET /memories?user_id=<scope>；带回溯源（ticket/时间）供详情展示。
// F2-5 分页：mem0 OSS REST 无 offset（server 侧只有 limit=top_k），按前 N*pageSize 条拉取后切片；
// 不再 500 条静默截断（上限 2000：超过说明该清理记忆而不是继续翻页，UI 用 hasMore+total 提示）。
export interface MemListOpts { page?: number; pageSize?: number }
export interface MemListPage { items: MemItem[]; page: number; pageSize: number; total: number; hasMore: boolean }
export async function memList(cfg: MemCfg, opts: MemListOpts = {}): Promise<MemListPage> {
  const page = Math.max(1, Math.floor(Number(opts.page) || 1));
  const pageSize = Math.min(200, Math.max(1, Math.floor(Number(opts.pageSize) || 50)));
  const want = Math.min(page * pageSize, 2000);
  const r = await mem0(cfg.url, `/memories?user_id=${encodeURIComponent(cfg.scope)}&limit=${want}`, "GET");
  const sidecar = readAllMemoryHits(); // §1 列表透出：每条附召回次数 hits 与权重 weight（weightFactor=召回×时效，不含相似度）
  const all = (Array.isArray(r) ? r : r?.results ?? []).map((x: any) => {
    const id = String(x.id);
    const createdAt = x.created_at || x.metadata?.at || "";
    const sc = sidecar[id];
    const hits = Math.max(0, Math.floor(Number(sc?.hits)) || 0);
    return {
      id,
      memory: String(x.memory ?? x.data ?? "").slice(0, 300),
      ticket: x.metadata?.ticket || "",
      attributedTo: x.attributed_to || "",
      createdAt,
      kind: (x.metadata?.kind === "correction" || x.metadata?.kind === "convention" || x.metadata?.kind === "episodic") ? x.metadata.kind : "",
      hits,
      weight: weightFactor(hits, ageDaysOf(createdAt || undefined, sc?.firstSeen)),
    };
  });
  return { items: all.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: all.length, hasMore: all.length >= want };
}
export interface MemItem { id: string; memory: string; ticket?: string; attributedTo?: string; createdAt?: string; kind?: string; hits?: number; weight?: number }
// kind：纠偏=一次性（correction）/ 约定=长期（convention）/ 过程=工单完结可清（episodic）；metadata 带 at 日期，检索透传后注入块可见
// PLAN-MEMORY-LIFECYCLE C 默认分级：ticket 非空且未显式指定 kind → episodic（工单过程性事实此前误落 convention，
// 工单完结后永远清不掉）；无 ticket → convention（全局对话/手动添加，旧调用方零感知）。显式传入 kind 永不覆盖。
export async function memAdd(cfg: MemCfg, userText: string, replyText: string, ticket?: string, kind?: MemKind) {
  const resolvedKind = kind ?? (ticket?.trim() ? "episodic" : "convention");
  // ponytail: add 走 LLM 抽取，实测 ~10s；3s 会把真实写入全掐死
  const messages: { role: string; content: string }[] = [{ role: "user", content: userText }];
  if (replyText) messages.push({ role: "assistant", content: replyText.slice(0, 2000) });
  await mem0(cfg.url, "/memories", "POST", {
    messages, user_id: cfg.scope, metadata: { ticket: ticket ?? "", at: new Date().toISOString(), kind: resolvedKind },
  }, 30_000);
}
export async function memDelete(cfg: MemCfg, id: string) {
  await mem0(cfg.url, `/memories/${encodeURIComponent(id)}`, "DELETE");
}

/** F3 记忆添加失败原因脱敏：SSE 帧对所有客户端可见——抹掉 mem0 内网地址/URL/密钥类 token，只留短分类原因；完整错误进服务端日志 */
export function sanitizeMemError(message: string): string {
  return message
    .replace(/https?:\/\/\S+/gi, "<mem0>")                      // URL（含内网地址/端口/路径）
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, "<mem0>")     // 裸 IP(:端口)
    .replace(/\b(?:sk|key|token|secret|bearer)[-_=][\w.-]{6,}/gi, "<key>") // 密钥类 token
    .replace(/\s+/g, " ").trim().slice(0, 80);
}

