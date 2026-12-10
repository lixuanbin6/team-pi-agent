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
