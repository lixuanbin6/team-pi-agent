// memory-inject.ts — G4 记忆/知识按角色裁剪（治理计划 PLAN-AGENT-GOVERNANCE §6）
// 纯函数、无 IO（只读 ROLES 配置），agent.ts 与单测共用：
//   * memoryQueryFor：注入检索的 query/limit 按角色语义差异化（只读角色问口径/约定，写角色问纠偏/工作流）
//   * injectsKnowledgeIndex：日志/测试类角色不注入知识库全量索引（~百行功能指针，注入纯浪费窗口）
//   * knowledgeIndexBlock：developer/fe-developer 的知识索引按「与当前工单相关」过滤（BATCH-EXEC 任务 1.5）
import { ROLES } from "./workflow";

export interface MemoryQuery { query: string; limit: number }

// 全局对话：通用 query（避免召回工单调试记忆导致开场接旧话茬）；
// 只读角色：审查/口径/环境语义，注入 4 条；写角色：约定/纠偏/工作流语义，注入 6 条。
export function memoryQueryFor(roleName: string, isGlobal: boolean): MemoryQuery {
  if (isGlobal) return { query: "长期约定 偏好 项目配置", limit: 4 };
  const role = ROLES[roleName];
  if (role?.readOnly) return { query: `${roleName} ${role.displayName ?? ""} 审查 口径 约定 环境`, limit: 4 };
  return { query: `${roleName} ${role?.displayName ?? ""} 项目约定 纠偏 工作流`, limit: 6 };
}

// 知识库全量索引只给开发/分析/审查流：logbot/prodlogbot/tester/testlog 等按名字判定跳过。
// 写法说明：按角色名语义匹配而非硬编码清单——新增同类角色（testlog/prodlogbot 类）自动生效。
export function injectsKnowledgeIndex(roleName: string): boolean {
  return !/log|test/i.test(roleName);
}

// ---------- G4 遗留：developer 工单级知识索引过滤（BATCH-EXEC-2026-12-10 任务 1.5） ----------

/** 工单上下文：title=工单标题/别名，project=项目名（Ticket 无独立 description/feature 字段，可选项留扩展） */
export interface TicketContext { ticketId?: string; project?: string; title?: string }

/**
 * 关键词提取：英文/数字 token（≥2 位，大小写归一）+ 中文段双字滑窗。
 * precision 不足无害（过滤为空会回退全量），recall 优先；单字与纯数字 token（如工单号 3809）区分度差，不取。
 */
export function ticketKeywords(ctx: TicketContext | undefined): string[] {
  const text = [ctx?.title, ctx?.project].filter((x): x is string => Boolean(x && x.trim())).join(" ");
  if (!text) return [];
  const words = new Set<string>();
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9_-]+/g)) words.add(m[0].toLowerCase());
  for (const seg of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const s = seg[0];
    for (let i = 0; i + 2 <= s.length; i++) words.add(s.slice(i, i + 2));
  }
  return [...words];
}

const isEntryRelevant = (entry: string, kws: string[]): boolean => kws.some((k) => entry.toLowerCase().includes(k));

const knowledgeBlock = (content: string): string => `<knowledge-index>\n${content}\n</knowledge-index>\n\n`;

/**
 * 知识索引注入块（agent.ts 注入点消费；raw 全文入参，IO 留在调用方）：
 *   * 非开发角色（developer/fe-developer 之外）→ 全量，现状形状逐字不变；
 *   * 无工单上下文（无标题/项目名）→ 全量（向后兼容）；
 *   * 条目按空行分段过滤（兼容列表/标题/缩进摘要等写法）；`#` 开头的结构性段落（如索引标题）不过滤；
 *   * 过滤后无条目命中 → 回退全量并在块内注明（避免开发者拿不到任何知识指针）；
 *   * 全命中 → 逐字全量。
 */
export function knowledgeIndexBlock(roleName: string, rawIndex: string, ticketCtx?: TicketContext): string {
  if (!rawIndex.trim()) return ""; // 与现状「索引文件不存在不注入」衔接
  if (!/developer/i.test(roleName)) return knowledgeBlock(rawIndex);
  const kws = ticketKeywords(ticketCtx);
  if (!kws.length) return knowledgeBlock(rawIndex); // 无工单上下文：保持现状全量
  const entries = rawIndex.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
  const structurals = entries.filter((e) => e.startsWith("#")); // 索引自身的标题/结构段不过滤
  const items = entries.filter((e) => !e.startsWith("#"));
  if (items.length <= 1) return knowledgeBlock(rawIndex); // 无从过滤（单条目/无空行分隔）→ 全量
  const hits = items.filter((e) => isEntryRelevant(e, kws));
  if (!hits.length) {
    const what = [ticketCtx?.title, ticketCtx?.project].filter(Boolean).join(" / ") || ticketCtx?.ticketId || "未知工单";
    return knowledgeBlock(`${rawIndex.trimEnd()}\n\n> 注：知识索引中未找到与当前工单（${what}）直接相关的条目，以下为回退的全量索引。`);
  }
  if (hits.length === items.length) return knowledgeBlock(rawIndex); // 全命中：逐字保持现状
  return knowledgeBlock([...structurals, ...hits].join("\n\n"));
}

// ---------- TODO-MEMORY-UPGRADE §1 重要性评分（CrewAI 式）：相似度 × 召回次数 × 时效衰减 ----------
// 纯函数：finalScore = score × (1 + min(hits,20)×0.1) × (30/(30+ageDays))。触发证据：记忆 407 条后
// 「相似度注入 6 条」信噪比下降——高频有效约定占坑，琐碎观察沉底（memSearch 宽召回后在此重排再截取）。

export const RECENCY_HORIZON_DAYS = 30;   // 衰减视界：ageDays=30 时时效因子减半，一年老条目只剩 ~0.08
export const HITS_CAP = 20;               // 召回封顶：×3.0 为上限，防单条热记忆永久霸坑
/** 存量中性老龄：无 createdAt/firstSeen 时按 45 天计衰减——按 0 会让评分上线前的 407 条老存量永不衰减、反压新条目（审查修复） */
export const UNKNOWN_AGE_DAYS = 45;

/**
 * ageDays 起算：条目 createdAt（mem0 metadata，若有）→ sidecar firstSeen → 都没有按中性老龄 UNKNOWN_AGE_DAYS（存量不豁免衰减）。
 * createdAt 解析失败同样逐级回退；未来时间钳到 0。
 */
export function ageDaysOf(createdAt?: string, firstSeenMs?: number, now = Date.now()): number {
  const ms = (() => {
    if (createdAt) { const t = Date.parse(createdAt); if (Number.isFinite(t)) return t; }
    if (Number.isFinite(firstSeenMs) && (firstSeenMs as number) > 0) return firstSeenMs as number;
    return NaN;
  })();
  if (!Number.isFinite(ms)) return UNKNOWN_AGE_DAYS; // 未知来源 → 中性老龄（全体一致，相对序仍纯相似度）
  return Math.max(0, (now - ms) / 86_400_000);
}

/** 权重因子（列表透出的 weight 即它：与 query 无关的召回 × 时效部分；score=0 时 finalScore 恒 0） */
export const weightFactor = (hits: number, ageDays: number): number =>
  (1 + Math.min(Math.max(0, hits || 0), HITS_CAP) * 0.1) * (RECENCY_HORIZON_DAYS / (RECENCY_HORIZON_DAYS + Math.max(0, ageDays)));

/**
 * 重排：宽召回候选（mem0 已按相似度降序）按 finalScore 降序。稳定排序 → 无 sidecar/无 createdAt 时
 * finalScore 全等 score，顺序退化为纯相似度（向后兼容，行为与旧版逐位一致）。
 * sidecar 形状与 memory-hits.json 一致：{ [id]: { hits?, firstSeen? } }。
 */
export function rerankByWeight<T extends { id: string; score?: number; createdAt?: string }>(
  items: T[],
  sidecar: Record<string, { hits?: number; firstSeen?: number }>,
  now = Date.now(),
): (T & { finalScore: number })[] {
  return items
    .map((item) => {
      const sc = sidecar[item.id];
      const hits = Math.max(0, Math.floor(Number(sc?.hits)) || 0);
      const score = Number(item.score) || 0;
      return { ...item, finalScore: score * weightFactor(hits, ageDaysOf(item.createdAt, sc?.firstSeen, now)) };
    })
    .sort((a, b) => b.finalScore - a.finalScore);
}

/** 宽召回倍数：截取 N 先取 3N（封顶 30）候选，重排才有「截取前」可言；无 sidecar 时结果与窄取一致 */
export const wideFetchLimit = (limit: number): number => Math.max(1, Math.min(Math.max(1, Math.floor(limit)) * 3, 30));
