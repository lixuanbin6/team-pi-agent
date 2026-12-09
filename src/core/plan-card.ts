// plan-card.ts — 计划卡解析/合并/推进（自 core/agent.ts 拆出，PLAN-v12 E 组工程收尾）
// 纯函数 + 会话级卡状态 Map。UI 只画一张卡：message_end 合并（泛化 1 步完成卡不覆盖多步主计划）；agent_end 全勾（收尾逻辑仍在 agent.ts）。
export interface PlanStepK { n: number; text: string; done?: boolean; doing?: boolean }
export const lastPlanOf = new Map<string, { title: string; steps: PlanStepK[] }>();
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
export function mergePlanK(prev: { title: string; steps: PlanStepK[] } | null, next: { title: string; steps: PlanStepK[] }): { title: string; steps: PlanStepK[] } {
  if (!prev) return { ...next, steps: seqAdvanceK(next.steps) };
  if (prev.title === next.title && prev.steps.length === next.steps.length) return { ...next, steps: seqAdvanceK(next.steps) };
  if (next.steps.length === 1 && prev.steps.length > 1) return { title: prev.title, steps: prev.steps.map((s) => ({ ...s, done: true, doing: false })) };
  if (prev.steps.length === 1 && next.steps.length > 1) return { ...next, steps: seqAdvanceK(next.steps) };
  return { ...next, steps: seqAdvanceK(next.steps) };
}
// 序贯：进入第 i 步 doing，前面未 done 的视为完成
export function seqAdvanceK<T extends PlanStepK[]>(steps: T): T {
  let doingIdx = -1;
  steps.forEach((s, i) => { if (s.doing && !s.done) doingIdx = i; });
  if (doingIdx <= 0) return steps;
  let changed = false;
  const out = steps.map((s, i) => {
    if (i < doingIdx && !s.done) { changed = true; return { ...s, done: true, doing: false }; }
    return s;
  });
  return (changed ? out : steps) as T;
}
const cleanKeyK = (s: string) =>
  s.replace(/（.*$/, "").replace(/\(.*$/, "").replace(/[^\p{L}\p{N}]+/gu, "");
// 已有卡时从 assistant 正文推进度（模型不再重发 PLAN 头也能走）：裸 STEP 行 + 步骤关键词 + 序贯
export function advancePlanK(prev: { title: string; steps: PlanStepK[] } | null, text: string): { title: string; steps: PlanStepK[] } | null {
  if (!prev?.steps?.length) return prev;
  const raw = String(text ?? "");
  if (!raw.trim()) return prev;
  const steps = prev.steps.map((s) => ({ ...s }));
  let changed = false;
  for (const line of raw.split("\n")) {
    const m = /^\s*(?:\*\*)?\s*STEP\s*(\d+)\s*(done|doing|完成|进行中)?/i.exec(line);
    if (!m) continue;
    const idx = steps.findIndex((s) => s.n === Number(m[1]));
    if (idx < 0) continue;
    const mark = (m[2] ?? "").toLowerCase();
    if (mark === "done" || mark === "完成") {
      if (!steps[idx].done) { steps[idx] = { ...steps[idx], done: true, doing: false }; changed = true; }
    } else if (mark === "doing" || mark === "进行中") {
      if (!steps[idx].doing) { steps[idx] = { ...steps[idx], doing: true, done: false }; changed = true; }
    }
  }
  if (!/STEP\s*\d+/i.test(raw) && !/PLAN[:：]/i.test(raw)) {
    let hit = -1;
    for (let i = 0; i < steps.length; i++) {
      const key = cleanKeyK(steps[i].text);
      if (key.length >= 4 && raw.includes(key)) hit = i;
    }
    if (hit >= 0 && !steps[hit].doing) {
      steps[hit] = { ...steps[hit], doing: true, done: false };
      changed = true;
    }
  }
  const doingIdx = steps.reduce((acc, s, i) => (s.doing && !s.done ? i : acc), -1);
  if (doingIdx > 0) {
    for (let i = 0; i < doingIdx; i++) {
      if (!steps[i].done) { steps[i] = { ...steps[i], done: true, doing: false }; changed = true; }
    }
  }
  return changed ? { ...prev, steps } : prev;
}
export const planToLines = (p: { title: string; steps: PlanStepK[] }) => [
  `PLAN: ${p.title}`,
  ...p.steps.map((s) => `STEP ${s.n}${s.done ? " done" : s.doing ? " doing" : ""} ${s.text}`.replace(/\s+/g, " ").trim()),
];
