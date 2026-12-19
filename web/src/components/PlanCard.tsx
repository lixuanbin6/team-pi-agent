// PlanCard.tsx — 对话计划卡 · 方向 2「工位仪表」（2026-11-13 用户选定）
// 历史消息（md.ts 还原）与 SSE 实时卡（Chat.tsx）共用同一套 DOM 与类名；
// 图标全部 CSS 绘制（✓ / 脉冲点 / 空心环），不引 emoji，也不给 DOMPurify 开 svg 白名单。
import { useEffect, useState } from "react";

export type PlanStep = { n: number; text: string; done?: boolean; doing?: boolean };

// kernel 结构化 Plan 的前端镜像（Phase 1 数据层；逻辑单一来源在 kernel plan-store.ts）
export type StepStatus = "pending" | "doing" | "done" | "failed";
export type PlanStatus = "active" | "completed" | "failed" | "aborted" | "superseded";
export interface PlanStepView { n: number; text: string; status: StepStatus }
export interface PlanView { id: string; title: string; steps: PlanStepView[]; status: PlanStatus; createdAt: number; updatedAt: number }

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function stepState(s: Pick<PlanStep, "done" | "doing">): "done" | "doing" | "todo" {
  return s.done ? "done" : s.doing ? "doing" : "todo";
}

// 卡片级状态：全 done → 已完成；有 doing 或部分完成 → 进行中；全待 → 计划
export function planPhase(steps: PlanStep[]) {
  const done = steps.filter((s) => stepState(s) === "done").length;
  const doing = steps.some((s) => stepState(s) === "doing");
  const allDone = steps.length > 0 && done === steps.length;
  const pct = steps.length ? Math.round((done / steps.length) * 100) : 0;
  const key = allDone ? "done" : doing || done > 0 ? "doing" : "pending";
  return { done, doing, allDone, pct, key } as const;
}

// 视图（结构化）状态：status 单字段
export function viewState(s: PlanStepView): "done" | "doing" | "todo" | "failed" {
  return s.status === "done" ? "done" : s.status === "doing" ? "doing" : s.status === "failed" ? "failed" : "todo";
}

export function planPhaseView(steps: PlanStepView[]) {
  const done = steps.filter((s) => s.status === "done").length;
  const doing = steps.some((s) => s.status === "doing");
  const allDone = steps.length > 0 && done === steps.length;
  const pct = steps.length ? Math.round((done / steps.length) * 100) : 0;
  const key = allDone ? "done" : doing || done > 0 ? "doing" : "pending";
  return { done, doing, allDone, pct, key } as const;
}

export function planCardClassView(steps: PlanStepView[], open: boolean, status: PlanStatus): string {
  if (status === "completed") return `plan-card in is-done${open ? " open" : ""}`;
  // failed/aborted/superseded 均归灰态；仅 active 且有进展（doing/done）才亮琥珀 doing 态
  const activeBusy = status === "active" && (steps.some((s) => s.status === "doing") || steps.some((s) => s.status === "done"));
  const mod = activeBusy ? " is-doing" : " is-pending";
  return `plan-card in${mod}${open ? " open" : ""}`;
}

const ICON: Record<"done" | "doing" | "todo", string> = {
  done: '<span class="ic ok" aria-hidden="true">✓</span>',
  doing: '<span class="ic" aria-hidden="true"><span class="pulse"></span></span>',
  todo: '<span class="ic ring" aria-hidden="true"></span>',
};

function pillOf(key: "done" | "doing" | "pending"): string {
  if (key === "done") return '<span class="in-pill done">已完成</span>';
  if (key === "doing") return '<span class="in-pill doing">进行中</span>';
  return '<span class="in-pill pending">计划</span>';
}

// 卡内结构（头 / 进度条 / 步骤 / 折角）——React 与 HTML 字符串两条渲染路共用
// U2：头部加 tone 图标块（CSS 绘制三杠清单 glyph，与 ProcessCard 基座同语言；字符串路不引 svg）
function cardInner(title: string, steps: PlanStep[]): string {
  const ph = planPhase(steps);
  const rows = steps
    .map((s) => {
      const st = stepState(s);
      const stTxt = st === "doing" ? '<span class="st">进行中</span>' : "";
      return `<div class="in-row ${st}">${ICON[st]}<span class="tx">${esc(s.text)}</span>${stTxt}</div>`;
    })
    .join("");
  return (
    `<button class="in-head" aria-expanded="false">` +
    `<span class="pcard-ic tone-accent plan-ic" aria-hidden="true"></span>` +
    `<span class="in-head-txt"><span class="in-kicker">PLAN</span><span class="in-title">${esc(title)}</span></span>${pillOf(ph.key)}</button>` +
    `<div class="in-track"><span class="in-bar"><i style="width:${ph.pct}%"></i></span>` +
    `<span class="in-frac"><b>${ph.done}</b>/${steps.length}</span><span class="in-pct">${ph.pct}%</span></div>` +
    `<div class="in-steps"><div>${rows}</div></div>` +
    `<div class="in-fold" aria-hidden="true"><span>步骤</span><i class="chev"></i></div>`
  );
}

export function planCardClass(steps: PlanStep[], open: boolean): string {
  const ph = planPhase(steps);
  const mod = ph.key === "done" ? " is-done" : ph.key === "doing" ? " is-doing" : " is-pending";
  return `plan-card in${mod}${open ? " open" : ""}`;
}

// 统一解析：剥 markdown 加粗，兼容 **PLAN:** / **STEP 1** / 中文冒号。
// 历史还原（md.ts）与 SSE 实时卡（Chat.tsx）共用，两路口径不许再漂移。
export function parsePlanLines(lines: string[]): { title: string; steps: PlanStep[] } {
  const title = (lines.find((l) => /^\s*(?:\*\*)?\s*PLAN[:：]/i.test(l)) ?? "")
    .replace(/^\s*(?:\*\*)?\s*PLAN[:：]\s*/i, "")
    .replace(/\*\*/g, "")
    .trim();
  const steps = lines
    .filter((l) => /^\s*(?:\*\*)?\s*STEP \d+/i.test(l))
    .map((l) => {
      const bare = l.replace(/\*\*/g, "").trim();
      const m = /^STEP (\d+)(\s*(?:done|doing)?)?\s*[/／:：—-]*\s*(.*)$/i.exec(bare);
      return { n: Number(m?.[1] ?? 0), text: m?.[3] ?? bare, done: /done/i.test(m?.[2] ?? ""), doing: /doing/i.test(m?.[2] ?? "") };
    });
  return { title: title || "执行计划", steps };
}

// md.ts 用：历史消息里 PLAN:/STEP 块还原成卡（完成态默认收成摘要，其余展开）
export function planCardHtml(title: string, steps: PlanStep[]): string {
  const open = planPhase(steps).key !== "done";
  return `<div class="${planCardClass(steps, open)}">${cardInner(title, steps)}</div>`;
}

const PLAN_LINE_RE = /^\s*(?:\*\*)?\s*(?:PLAN[:：]|STEP \d+\b)/i;

// 从一条消息全文提取计划（无 PLAN 行 → null）。历史恢复 / delta 流式解析共用。
export function extractPlanFromText(text: string): { title: string; steps: PlanStep[] } | null {
  const lines = String(text ?? "").split("\n").map((l) => l.trim()).filter((l) => PLAN_LINE_RE.test(l));
  if (!lines.some((l) => /PLAN[:：]/i.test(l))) return null;
  const p = parsePlanLines(lines);
  return p.steps.length ? p : null;
}

// 剥掉 PLAN/STEP 行（双卡去重：实时卡已在，消息体不再重复渲染计划）
export function stripPlanFromText(text: string): string {
  const out = String(text ?? "").split("\n").filter((l) => !PLAN_LINE_RE.test(l));
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// 历史恢复：只看当前回合（最后一条 user 之后）；更早的计划不拖到新回合（新消息不复用旧卡）。
// 末尾 1 步泛化完成卡只用来把主计划标全 done。
export function planFromHistory(msgs: { who: string; text: string }[]): { title: string; steps: PlanStep[] } | null {
  let lastU = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const w = msgs[i]?.who;
    if (w === "你" || w === "user") { lastU = i; break; }
  }
  let generic: { title: string; steps: PlanStep[] } | null = null;
  for (let i = msgs.length - 1; i > lastU; i--) {
    const m = msgs[i];
    if (!m || m.who === "system") continue;
    const p = extractPlanFromText(m.text ?? "");
    if (!p) continue;
    if (p.steps.length > 1) return p; // 多步主计划直接采用；泛化卡忽略（规格修订 2）
    if (!generic) generic = p;
  }
  return generic;
}

// 刷新/切线恢复：优先历史消息里的主计划；历史没有（PLAN 还在 streaming 缓冲）再从 streaming 正文抽。
// SSE planBuf 只累积本次连接的 delta——刷新后不补抽 streaming，计划卡会一直空到模型重发 PLAN 块。
export function planFromHistoryStream(
  msgs: { who: string; text: string }[],
  streamingText?: string,
): { title: string; steps: PlanStep[] } | null {
  const fromHist = planFromHistory(msgs);
  if (fromHist) return fromHist;
  if (!streamingText) return null;
  return extractPlanFromText(streamingText);
}

// Chat.tsx 用：SSE 实时卡（Phase 1：kernel 结构化 PlanView；状态即真实上报，无前端补勾）
// 完成即收成摘要；点头部 / 折角展开。data-live 供 Chat 折叠委托跳过（自管 open）
export function PlanCard({ plan }: { plan: PlanView }) {
  const ph = planPhaseView(plan.steps);
  const [open, setOpen] = useState(plan.status === "active");
  useEffect(() => { if (plan.status === "completed" || plan.status === "aborted") setOpen(false); }, [plan.status]);
  const pill = plan.status === "completed" ? '<span class="in-pill done">已完成</span>'
    : plan.status === "failed" ? '<span class="in-pill block">失败</span>'
    : plan.status === "aborted" ? '<span class="in-pill pending">已中断</span>'
    : plan.status === "superseded" ? '<span class="in-pill pending">已取代</span>'
    : ph.key === "doing" ? '<span class="in-pill doing">进行中</span>'
    : '<span class="in-pill pending">计划</span>';
  const stTxt = (st: "done" | "doing" | "todo" | "failed") => st === "doing" ? "进行中" : st === "failed" ? "失败" : "";
  // 内联豁免：进度条宽度随计划完成比例变化。
  return (
    <div className={planCardClassView(plan.steps, open, plan.status)} data-live="1">
      <button className="in-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="pcard-ic tone-accent plan-ic" aria-hidden="true" />
        <span className="in-head-txt">
          <span className="in-kicker">PLAN</span>
          <span className="in-title">{plan.title}</span>
        </span>
        <span dangerouslySetInnerHTML={{ __html: pill }} />
      </button>
      <div className="in-track" aria-live="polite">
        <span className="in-bar"><i style={{ width: `${ph.pct}%` }} /></span>
        <span className="in-frac"><b>{ph.done}</b>/{plan.steps.length}</span>
        <span className="in-pct">{ph.pct}%</span>
      </div>
      <div className="in-steps"><div>
        {plan.steps.map((s, i2) => {
          const st = viewState(s);
          return (
            <div className={`in-row ${st}`} key={i2}>
              {st === "done" ? <span className="ic ok" aria-hidden="true">✓</span>
                : st === "doing" ? <span className="ic" aria-hidden="true"><span className="pulse" /></span>
                : st === "failed" ? <span className="ic fail" aria-hidden="true">✕</span>
                : <span className="ic ring" aria-hidden="true" />}
              <span className="tx">{s.text}</span>
              {stTxt(st) && <span className="st">{stTxt(st)}</span>}
            </div>
          );
        })}
      </div></div>
      <div className="in-fold" aria-hidden="true" onClick={() => setOpen((o) => !o)}>
        <span>步骤</span>
        <i className="chev" />
      </div>
    </div>
  );
}