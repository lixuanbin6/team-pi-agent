// plan-store.ts — 计划结构化实体（Phase 1 数据层）
// 纯状态机：真实进度只来自 set_plan/update_step 工具与显式 done/doing 标记；绝不猜测、绝不补勾（规格反目标）。
// IO（持久化）在下方：readCurrentHist/writeCurrentHist 挂载 HistFile.plans（任务 2）。

export type StepStatus = "pending" | "doing" | "done" | "failed";
export interface PlanStep { n: number; text: string; status: StepStatus }
export type PlanStatus = "active" | "completed" | "failed" | "aborted" | "superseded";
export interface Plan {
  id: string;
  title: string;
  steps: PlanStep[];
  status: PlanStatus;
  createdAt: number;
  updatedAt: number;
}

// ---------- 纯函数 ----------

export function newPlan(title: string, steps: string[], now: number): Plan {
  return {
    id: crypto.randomUUID(),
    title,
    steps: steps.map((text, i) => ({ n: i + 1, text, status: "pending" as StepStatus })),
    status: "active",
    createdAt: now,
    updatedAt: now,
  };
}

// 单步状态更新：越界 n 返回 null；done 为吸收态（done→pending/doing 拒绝，规格修订 5——防模型重复/乱序上报引发进度回退抖动）；
// failed 允许显式更正为 doing/done（真实重试语义）；全 done → completed；任一 failed → failed；其余 active
export function applyStep(plan: Plan, n: number, status: StepStatus, now: number): Plan | null {
  const idx = plan.steps.findIndex((s) => s.n === n);
  if (idx < 0) return null;
  if (plan.steps[idx].status === "done" && status !== "done") return null;
  const steps = plan.steps.map((s) => (s.n === n ? { ...s, status } : s));
  const planStatus: PlanStatus = steps.some((s) => s.status === "failed")
    ? "failed"
    : steps.every((s) => s.status === "done")
      ? "completed"
      : "active";
  return { ...plan, steps, status: planStatus, updatedAt: now };
}

// 用户中止：active → aborted；步骤真实状态原样保留（不补勾）
export function abortPlan(plan: Plan, now: number): Plan {
  if (plan.status !== "active") return plan;
  return { ...plan, status: "aborted", updatedAt: now };
}

// 被新 set_plan 取代：仅 active → superseded；终态（completed/failed/aborted）保持原样
export function archiveForReplacement(plan: Plan, now: number): Plan {
  if (plan.status !== "active") return plan;
  return { ...plan, status: "superseded", updatedAt: now };
}

export interface ParsedPlanText { title: string; steps: { text: string; done?: boolean; doing?: boolean }[] }

// 降级合并（模型未调工具、正文含 PLAN: 块时）：
// - 泛化卡（1 步）遇多步 active 主计划 → 忽略（修订 2：不再顺带全勾主计划）
// - 其余情况采纳 parsed，状态只认显式 done/doing 标记（不补勾）
// - 与 current 完全一致 → changed:false（不重复广播）
export function applyParsedText(
  current: Plan | null,
  parsed: ParsedPlanText,
  now: number,
): { plan: Plan; changed: boolean } | null {
  if (!parsed?.steps?.length) return null;
  const isGeneric = parsed.steps.length === 1;
  if (current && isGeneric && current.steps.length > 1) return { plan: current, changed: false };
  const statuses: StepStatus[] = parsed.steps.map((s) =>
    s.done ? "done" : s.doing ? "doing" : "pending",
  );
  const planStatus: PlanStatus = statuses.every((s) => s === "done") ? "completed" : "active";
  if (current) {
    const sameShape = current.title === parsed.title && current.steps.length === parsed.steps.length;
    if (sameShape) {
      const merged: Plan = {
        ...current,
        // 已 done 步骤不回退（降级重复/乱序上报防抖动，规格修订 5）
        steps: current.steps.map((s, i) => ({ ...s, status: s.status === "done" && statuses[i] !== "done" ? "done" as StepStatus : statuses[i] })),
        status: planStatus,
        updatedAt: now,
      };
      const unchanged =
        current.status === merged.status &&
        current.steps.every((s, i) => s.status === merged.steps[i].status);
      return unchanged ? { plan: current, changed: false } : { plan: merged, changed: true };
    }
  }
  const fresh = newPlan(parsed.title, parsed.steps.map((s) => s.text), now);
  const plan: Plan = {
    ...fresh,
    steps: fresh.steps.map((s, i) => ({ ...s, status: statuses[i] })),
    status: planStatus,
  };
  return { plan, changed: true };
}


// ---------- IO：HistFile.plans 持久化（任务 2） ----------
// marker 行不走 appendHist（其 role 由 key 派生，写不进 role:"plan"）——直接 push 进 file.msgs 后 writeCurrentHist。
import { readCurrentHist, writeCurrentHist } from "./history";

export function getPlanState(key: string): { active: Plan | null; history: Plan[] } {
  // active = 槽位计划（plans 最后一条，含终态——规格 §5.3：终态条保留钉顶展示，直到被新 setPlan 归档）
  // 读路径容错：文件损坏时读侧返回空（/history 不 500），写路径仍会拒写并抛错（见 setPlan/updateStep）
  let plans: Plan[] = [];
  try { plans = readCurrentHist(key)?.file.plans ?? []; } catch { plans = []; }
  return { active: plans.length ? plans[plans.length - 1] : null, history: plans };
}

// 归档 marker 行：role==="plan"，text 为可 JSON 解析的终态快照（Phase 2 chip 渲染消费）
function markerMsg(p: Plan): { at: string; role: string; who: string; text: string } {
  const done = p.steps.filter((s) => s.status === "done").length;
  return {
    at: new Date(p.updatedAt).toISOString(),
    role: "plan",
    who: "plan",
    text: JSON.stringify({ planId: p.id, title: p.title, status: p.status, done, total: p.steps.length, at: p.updatedAt }),
  };
}

export function setPlan(key: string, title: string, steps: string[]): Plan {
  const cur = readCurrentHist(key);
  const plans = cur?.file.plans ?? [];
  const prevSlot = plans.length ? plans[plans.length - 1] : null;
  const now = Date.now();
  const next = newPlan(title, steps, now);
  // 仅仍为 active 的槽位计划归档为 superseded；终态原样保留（真实状态）
  const history = prevSlot
    ? [...plans.map((p) => (p.id === prevSlot.id ? archiveForReplacement(p, now) : p)), next]
    : [next];
  const file = cur?.file ?? { msgs: [] };
  const mutated = { ...file, plans: history };
  if (prevSlot) {
    mutated.msgs = [...mutated.msgs, markerMsg({ ...prevSlot, status: archiveForReplacement(prevSlot, now).status, updatedAt: now })];
  }
  writeCurrentHist(key, mutated);
  return next;
}

export function updateStep(key: string, n: number, status: StepStatus): Plan | null {
  const cur = readCurrentHist(key);
  const plans = cur?.file.plans ?? [];
  const idx = plans.length - 1;
  const slot = idx >= 0 ? plans[idx] : null;
  if (!slot || slot.status !== "active") return null;
  const updated = applyStep(slot, n, status, Date.now());
  if (!updated) return null;
  writeCurrentHist(key, { ...cur!.file, plans: plans.map((p, i) => (i === idx ? updated : p)) });
  return updated;
}

export function markAbortedPlan(key: string): Plan | null {
  const cur = readCurrentHist(key);
  const plans = cur?.file.plans ?? [];
  const idx = plans.length - 1;
  const slot = idx >= 0 ? plans[idx] : null;
  if (!slot || slot.status !== "active") return null;
  const updated = abortPlan(slot, Date.now());
  writeCurrentHist(key, { ...cur!.file, plans: plans.map((p, i) => (i === idx ? updated : p)) });
  return updated;
}

// 降级路径落盘（message_end 正文 PLAN 块）：解析合并 + 持久化。
// 同形状（同标题同步数）→ 槽位原位更新；不同卡/无槽位 → 走 setPlan 归档新建，再贴回显式状态；泛化卡忽略不写。
export function applyParsedPlan(key: string, parsed: ParsedPlanText): { plan: Plan; changed: boolean } | null {
  const cur = readCurrentHist(key);
  const plans = cur?.file.plans ?? [];
  const slot = plans.length ? plans[plans.length - 1] : null;
  const r = applyParsedText(slot, parsed, Date.now());
  if (!r) return null;
  if (!r.changed) return { plan: slot ?? r.plan, changed: false };
  if (slot && r.plan.id === slot.id) {
    writeCurrentHist(key, { ...cur!.file, plans: [...plans.slice(0, -1), r.plan] });
    return r;
  }
  setPlan(key, parsed.title, parsed.steps.map((s) => s.text));
  const cur2 = readCurrentHist(key);
  if (cur2?.file.plans?.length) {
    writeCurrentHist(key, { ...cur2.file, plans: [...cur2.file.plans.slice(0, -1), r.plan] });
  }
  return { plan: r.plan, changed: true };
}
