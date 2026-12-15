// planStore.ts — 计划卡唯一数据源（Phase 1 数据层）
// kernel 结构化 Plan 的前端镜像（跨构建边界不共享代码；逻辑单一来源在 kernel plan-store.ts）。
// 帧合并：plan.updatedAt 单调（SSE 乱序/重放旧帧直接丢弃）；恢复：/history 的 plans 字段优先，旧文本计划走 extractPlanFromText 兜底。
import { useEffect, useState } from "react";
import { extractPlanFromText, planFromHistory } from "../components/PlanCard";

export type StepStatus = "pending" | "doing" | "done" | "failed";
export type PlanStatus = "active" | "completed" | "failed" | "aborted" | "superseded";
export interface PlanStepView { n: number; text: string; status: StepStatus }
export interface PlanView {
  id: string;
  title: string;
  steps: PlanStepView[];
  status: PlanStatus;
  createdAt: number;
  updatedAt: number;
}

export interface PlanSnapshot { key: string; active: PlanView | null; history: PlanView[] }

let snap: PlanSnapshot = { key: "", active: null, history: [] };
const subs = new Set<() => void>();
const notify = () => subs.forEach((fn) => fn());

// 换线：清空视图（openConv 恢复由 restoreFromHistory 负责；跨回合存活——没有任何回合级清空 API）
export function switchTo(key: string): void {
  if (snap.key === key) return;
  snap = { key, active: null, history: [] };
  notify();
}

// SSE plan 帧：updatedAt 单调合并，旧帧丢弃
// 显式清空视图（会话清空/cleared 语义：switchTo 幂等会跳过同 key，这里强制清）
export function clearView(): void {
  snap = { ...snap, active: null, history: [] };
  notify();
}

export function applyFrame(plan: PlanView): void {
  const cur = snap.active;
  if (cur && plan.updatedAt <= cur.updatedAt) return;
  snap = { ...snap, active: plan };
  notify();
}

// 旧文本计划 → PlanView（存量会话兼容；只认显式 done/doing 标记——extractPlanFromText 口径）
function legacyToView(p: { title: string; steps: { n: number; text: string; done?: boolean; doing?: boolean }[] }): PlanView {
  const now = Date.now();
  const steps = p.steps.map((s) => ({ n: s.n, text: s.text, status: (s.done ? "done" : s.doing ? "doing" : "pending") as StepStatus }));
  const status = steps.length > 0 && steps.every((s) => s.status === "done") ? "completed" as const : "active" as const;
  return { id: `legacy-${now}`, title: p.title, steps, status, createdAt: now, updatedAt: now };
}

// 历史恢复：plans.active 优先（kernel 持久化真源）；无 plans 字段的旧会话从消息文本兜底抽取。
// 换线守卫：restore 只作用于发起它的线，迟到响应不覆盖已切到的线。
export function restoreFromHistory(
  key: string,
  h: { plans?: { active: PlanView | null; history?: PlanView[] }; msgs?: { who?: string; text: string }[] },
): void {
  if (snap.key !== key) return; // 已换线：旧线的恢复结果丢弃
  if (h.plans) {
    snap = { ...snap, active: h.plans.active ?? null, history: h.plans.history ?? [] };
    notify();
    return;
  }
  const extracted = planFromHistory((h.msgs ?? []).map((m) => ({ who: m.who ?? "", text: m.text })))
    ?? (h.msgs ?? []).slice(-1).filter((m) => (m.who ?? "") !== "user").map((m) => extractPlanFromText(m.text)).find((p) => p) ?? null;
  snap = { ...snap, active: extracted ? legacyToView(extracted) : null, history: [] };
  notify();
}

export function subscribe(fn: () => void): () => void {
  subs.add(fn);
  return () => subs.delete(fn);
}

export function getSnapshot(): PlanSnapshot {
  return snap;
}

// React 16.8+ 兼容（不依赖 useSyncExternalStore）：订阅 + 取快照
export function usePlan(): PlanSnapshot {
  const [, force] = useState(0);
  useEffect(() => subscribe(() => force((n) => n + 1)), []);
  return snap;
}
