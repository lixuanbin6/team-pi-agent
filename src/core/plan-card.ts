// plan-card.ts — 计划卡正文解析（Phase 1 数据层后仅保留降级解析与行序列化）
// 合并/推进/持久化已迁至 plan-store.ts（结构化实体）；本文件不再持有任何会话状态。
// 降级口径：只认显式 done/doing 标记；泛化卡保护在 plan-store.applyParsedText（规格修订 2/3）。
export interface PlanStepK { n: number; text: string; done?: boolean; doing?: boolean }
export function parsePlanText(text: string): { title: string; steps: PlanStepK[] } | null {
  const lines = String(text ?? "").split("\n").map((l) => l.trim()).filter((l) => /^\s*(?:\*\*)?\s*(?:PLAN[:：]|STEP \d+\b)/i.test(l));
  if (!lines.some((l) => /PLAN[:：]/i.test(l))) return null;
  const title = (lines.find((l) => /PLAN[:：]/i.test(l)) ?? "").replace(/^\s*(?:\*\*)?\s*PLAN[:：]\s*/i, "").replace(/\*\*/g, "").trim() || "执行计划";
  const steps = lines.filter((l) => /STEP \d+/i.test(l)).map((l) => {
    const bare = l.replace(/\*\*/g, "").trim();
    const m = /^STEP (\d+)\s*(done|doing)?\s*[\/／:：—-]*\s*(.*)$/i.exec(bare);
    return { n: Number(m?.[1] ?? 0), text: m?.[3] ?? bare, done: /done/i.test(m?.[2] ?? ""), doing: /doing/i.test(m?.[2] ?? "") };
  });
  return steps.length ? { title, steps } : null;
}
export const planToLines = (p: { title: string; steps: PlanStepK[] }) => [
  `PLAN: ${p.title}`,
  ...p.steps.map((s) => `STEP ${s.n}${s.done ? " done" : s.doing ? " doing" : ""} ${s.text}`.replace(/\s+/g, " ").trim()),
];
