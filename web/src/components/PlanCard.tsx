// PlanCard.tsx — 对话计划卡 · 方向 2「工位仪表」（2026-11-13 用户选定）
// 历史消息（md.ts 还原）与 SSE 实时卡（Chat.tsx）共用同一套 DOM 与类名；
// 图标全部 CSS 绘制（✓ / 脉冲点 / 空心环），不引 emoji，也不给 DOMPurify 开 svg 白名单。
import { useEffect, useState } from "react";

export type PlanStep = { n: number; text: string; done?: boolean; doing?: boolean };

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
      const m = /^STEP (\d+)(\s*(?:done|doing)?)?\s*[\/／:：—-]*\s*(.*)$/i.exec(bare);
      return { n: Number(m?.[1] ?? 0), text: m?.[3] ?? bare, done: /done/i.test(m?.[2] ?? ""), doing: /doing/i.test(m?.[2] ?? "") };
    });
  return { title: title || "执行计划", steps };
}

// md.ts 用：历史消息里 PLAN:/STEP 块还原成卡（完成态默认收成摘要，其余展开）
export function planCardHtml(title: string, steps: PlanStep[]): string {
  const open = planPhase(steps).key !== "done";
  return `<div class="${planCardClass(steps, open)}">${cardInner(title, steps)}</div>`;
}

// Chat.tsx 用：SSE 实时卡。完成即收成摘要；点头部 / 折角展开。data-live 供 Chat 折叠委托跳过（自管 open）
export function PlanCard({ title, steps }: { title: string; steps: PlanStep[] }) {
  const ph = planPhase(steps);
  const [open, setOpen] = useState(!ph.allDone);
  useEffect(() => { if (ph.allDone) setOpen(false); }, [ph.allDone]);
  return (
    <div className={planCardClass(steps, open)} data-live="1">
      <button className="in-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="in-head-txt">
          <span className="in-kicker">PLAN</span>
          <span className="in-title">{title}</span>
        </span>
        {ph.key === "done" ? <span className="in-pill done">已完成</span>
          : ph.key === "doing" ? <span className="in-pill doing">进行中</span>
          : <span className="in-pill pending">计划</span>}
      </button>
      <div className="in-track">
        <span className="in-bar"><i style={{ width: `${ph.pct}%` }} /></span>
        <span className="in-frac"><b>{ph.done}</b>/{steps.length}</span>
        <span className="in-pct">{ph.pct}%</span>
      </div>
      <div className="in-steps"><div>
        {steps.map((s, i) => {
          const st = stepState(s);
          return (
            <div className={`in-row ${st}`} key={i}>
              {st === "done" ? <span className="ic ok" aria-hidden="true">✓</span>
                : st === "doing" ? <span className="ic" aria-hidden="true"><span className="pulse" /></span>
                : <span className="ic ring" aria-hidden="true" />}
              <span className="tx">{s.text}</span>
              {st === "doing" && <span className="st">进行中</span>}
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
