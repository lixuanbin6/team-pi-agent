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

// 进度合并：同一计划推进度；泛化完成卡（执行计划 1 步）不覆盖多步主计划，而是把主计划全勾。
// 根因：模型收尾常另发 “PLAN: 执行计划 / STEP 1 done”，直接 setPlan 会把 4 步 0% 顶成 1/1 或留着两张卡。
export function mergePlan(
  prev: { title: string; steps: PlanStep[] } | null,
  next: { title: string; steps: PlanStep[] },
): { title: string; steps: PlanStep[] } {
  if (!prev) return { ...next, steps: seqAdvance(next.steps) };
  const samePlan = prev.title === next.title && prev.steps.length === next.steps.length;
  if (samePlan) return { ...next, steps: seqAdvance(next.steps) }; // 同计划：新的带 done/doing，直接用
  if (next.steps.length === 1 && prev.steps.length > 1) {
    return { title: prev.title, steps: prev.steps.map((s) => ({ ...s, done: true, doing: false })) };
  }
  if (prev.steps.length === 1 && next.steps.length > 1) return { ...next, steps: seqAdvance(next.steps) }; // 泛化 → 具体计划：换
  return { ...next, steps: seqAdvance(next.steps) }; // 新一轮计划
}

// 序贯推进：最后一个 doing 是当前步，前面未标 done 的步骤视为已完成（模型常不回标，两步同时 doing 也能勾前一步）
export function seqAdvance<T extends PlanStep[]>(steps: T): T {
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

const cleanKey = (s: string) =>
  s.replace(/（.*$/, "").replace(/\(.*$/, "").replace(/[^\p{L}\p{N}]+/gu, "");

// 已有卡时从正文推进度（模型不再重发 PLAN 头也能走）。
// ① 裸 STEP n done/doing 行 ② 步骤关键词命中（取最后一个命中为 doing）③ 序贯勾完前面的步骤。
// 含 PLAN:/STEP 块的声明正文不参与关键词（避免首卡把自己跳到最后一步）。
export function advancePlan<T extends { title: string; steps: PlanStep[] }>(prev: T | null, text: string): T | null {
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
      const key = cleanKey(steps[i].text);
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
    if (p.steps.length > 1) return generic ? mergePlan(p, generic) : p;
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

// Chat.tsx 用：SSE 实时卡。完成即收成摘要；点头部 / 折角展开。data-live 供 Chat 折叠委托跳过（自管 open）
export function PlanCard({ title, steps }: { title: string; steps: PlanStep[] }) {
  const ph = planPhase(steps);
  const [open, setOpen] = useState(!ph.allDone);
  useEffect(() => { if (ph.allDone) setOpen(false); }, [ph.allDone]);
  return (
    <div className={planCardClass(steps, open)} data-live="1">
      <button className="in-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="pcard-ic tone-accent plan-ic" aria-hidden="true" />
        <span className="in-head-txt">
          <span className="in-kicker">PLAN</span>
          <span className="in-title">{title}</span>
        </span>
        {ph.key === "done" ? <span className="in-pill done">已完成</span>
          : ph.key === "doing" ? <span className="in-pill doing">进行中</span>
          : <span className="in-pill pending">计划</span>}
      </button>
      <div className="in-track" aria-live="polite">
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
