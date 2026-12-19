// 表单只持有草稿；提交、取消及批准由列表接线。
// 2026-12-17 AskDock 一次到位改造：wa 视觉结构 + recommended 推荐项 + preview 暗色预览块
// + per-question notes + 键盘流（1-4 选选项 / Enter 提交 / Esc 折叠）。
import { useEffect, useState } from "react";
import { asQuestions, patchPickOption, patchPickOther } from "./ask-protocol";
import type { AskDrafts, AskQuestionView } from "./ask-protocol";

type AskOption = string | { label: string; description?: string };
type Question = { question: string; options?: AskOption[]; multiSelect?: boolean };

export interface AskCardAsk {
  id: string;
  question: string;
  options: AskOption[];
  multiSelect?: boolean;
  detail?: string;
  expiresAt?: number;
  expired?: boolean;
  stale?: boolean;
  recordId?: string;
  cancelled?: boolean; // 决策记录已取消 → 整卡只读（选项禁用、无输入行、徽标）
  questions?: AskQuestionView[]; // 结构化问题体（内核 2026-12-17 协议；刷新后由落盘投影恢复）
}

/** GET /decisions/:id 详情投影（页面拉取后传入；组件不发请求） */
export interface AskCardDetailItem {
  itemId: string;
  kind: string;
  title: string;
  status: string;
  externalRef?: string;
  note?: string; // 失败/结果原因（gitlab.merge_request 上卡展示）
  payloadHint?: { source?: string; target?: string; files?: string[]; filesTotal?: number; commits?: string[] }; // gitlab.merge_request 结构化明细
}
export interface AskCardDetail {
  id: string;
  state?: string; // 十态（后端 deriveDecisionState）；终态不显示批准区块
  approved?: boolean; // record.approval 存在 →「已批准，执行中」态
  items?: AskCardDetailItem[];
}

/** 终态/失效集合：与后端十态语义一致——取消即终止、failed/verify/done/expired 均不再接受批准 */
const TERMINAL_STATES = new Set(["cancelled", "failed", "verify", "done", "expired"]);

export interface AskCardProps {
  ask: AskCardAsk;
  agentName?: string;
  questions?: Question[];
  submitError?: string;
  /** 决策详情（页面拉取传入）：recordId+items 非空 → 批准清单区块 */
  detail?: AskCardDetail | null;
  /** 批准清单回调：参数=待批（pending）条目的 itemIds；缺省不渲染按钮（区块仍可只读展示） */
  onApprove?: (itemIds: string[]) => void;
  /** 批准失败文案（403 等后端 error 原文由页面透传） */
  approveError?: string;
  onAnswer: (answer: string) => void;
  onDismiss: () => void;
  onCollapse?: () => void;
  onRegenerate?: (question: string) => void;
  /** 显式取消：recordId 存在时由列表调用决策取消接口（终止决策记录，非仅收起卡片）；缺省则 onDismiss 仅收起 */
  onCancel?: () => void;
  /** 受控草稿（AskList 持有：展开卡与折叠便签共享同一份，收起/展开不丢）；缺省组件内自持 */
  drafts?: AskDrafts;
  onDraftChange?: (d: AskDrafts) => void;
}

// ---------- 批准风险分级（L3 设计）：流转=单击；创建=显式按钮；删除/关闭=输入工单号确认 ----------
const DESTRUCTIVE_HINT = /(delete|close|cancel|删除|关闭|作废)/i;

function ApproveBlock({ detail, approved, showApprove, approveError, onApprove }: {
  detail: AskCardDetail; approved: boolean; showApprove: boolean; approveError?: string; onApprove?: (ids: string[]) => void;
}) {
  const items = detail.items ?? [];
  const kinds = items.map((x) => x.kind ?? "");
  const destructive = kinds.some((k) => DESTRUCTIVE_HINT.test(k));
  const hasCreate = kinds.some((k) => k === "yunxiao.create" || k === "create");
  const pendingIds = items.filter((x) => x.status === "pending").map((x) => x.itemId);
  const [confirmText, setConfirmText] = useState("");
  // 删除/关闭类：输入其中一条 title 的工单号（如 HLKCRM-5200）才解锁批准键
  const refNumbers = items.map((x) => (x.title.match(/HLKCRM-\d+/)?.[0] ?? "")).filter(Boolean);
  const destructiveUnlocked = !destructive || (confirmText.trim() !== "" && refNumbers.includes(confirmText.trim().toUpperCase()));
  return (
    <div className="ask-approve">
      <ul className="ask-approve-list">
        {items.map((x) => {
          const hint = x.payloadHint;
          const commits = hint?.commits ?? [];
          const files = hint?.files ?? [];
          return (
            <li key={x.itemId}>
              {x.kind && <span className={`ask-item-kind kind-${x.kind.replace(/\./g, "-")}`}>{x.kind}</span>}
              {x.title}
              {x.kind === "gitlab.merge_request" && hint && (
                <div className="ask-gitlab-detail">
                  <div className="ask-gitlab-route">[source] {hint.source} → [target] {hint.target}</div>
                  {commits.length > 0 && (
                    <details className="ask-gitlab-fold"><summary>提交 {commits.length}</summary>
                      <ul className="ask-gitlab-list">{commits.map((c, i2) => <li key={i2}>{c}</li>)}</ul>
                    </details>
                  )}
                  {files.length > 0 && (
                    <details className="ask-gitlab-fold"><summary>变更文件 {hint.filesTotal ?? files.length}</summary>
                      <ul className="ask-gitlab-list">{files.map((f, i2) => <li key={i2}>{f}</li>)}</ul>
                    </details>
                  )}
                </div>
              )}
              {x.status === "done" && x.externalRef && <div className="ask-gitlab-mr"><a href={x.externalRef} target="_blank" rel="noreferrer">{x.externalRef}</a></div>}
              {x.note && <div className={`ask-gitlab-note${x.status === "done" ? " ok" : ""}`}>{x.note}</div>}
            </li>
          );
        })}
      </ul>
      {approved && <em className="ask-approved-note">已批准，执行中</em>}
      {!approved && showApprove && destructive && (
        <div className="ask-destructive-confirm">
          <span className="ask-destructive-warn">⚠ 撤销类操作不可自动回退：输入清单中任一工单号以确认</span>
          <input value={confirmText} onChange={(e) => setConfirmText(e.target.value)}
            placeholder={refNumbers[0] ?? "工单号"} aria-label="输入工单号确认撤销类操作" />
        </div>
      )}
      {!approved && showApprove && approveError && <div role="alert" className="ask-approve-error">{approveError}</div>}
      {!approved && showApprove && onApprove && (
        <button className="ask-approve-btn" disabled={!pendingIds.length || !destructiveUnlocked} onClick={() => onApprove(pendingIds)}>
          {destructive ? "确认执行撤销" : hasCreate ? "批准创建" : "批准流转"}
        </button>
      )}
    </div>
  );
}

function QuestionFields({ q, qi, total, draft, update, disabled, showKeyboardHint }: {
  q: AskQuestionView; qi: number; total: number; draft: AskDrafts[number] | undefined;
  update: (d: AskDrafts[number]) => void; disabled: boolean; showKeyboardHint: boolean;
}) {
  const d = draft ?? { selected: [], other: false, text: "", notes: "" };
  const multi = q.multiSelect === true;
  const selectedPreview = [...(d.other ? [] : d.selected)]
    .map((label) => q.options?.find((o) => o.label === label)?.preview)
    .find(Boolean);
  return (
    <div className="ask-question">
      <div className="ask-q">
        {total > 1 && <b>Q{qi + 1} · </b>}
        {q.question}
        {q.header && <span className="ask-q-header">{q.header}</span>}
        {qi === 0 && showKeyboardHint && !disabled && <span className="ask-kbd-hint">1-4 选择 · Enter 提交 · Esc 收起</span>}
      </div>
      {q.options?.map((o, oi) => {
        const checked = !d.other && d.selected.includes(o.label);
        const recommended = q.recommended === oi;
        return (
          <button type="button" className={`ask-opt${checked ? " on" : ""}${recommended ? " recommended" : ""}`} key={oi}
            aria-pressed={checked} disabled={disabled}
            onClick={() => update(patchPickOption(d, o.label, multi))}>
            <span aria-hidden="true" className={`ask-mark${multi ? " multi" : ""}`} />
            <span>
              {o.label}
              {recommended && <span className="ask-rec-badge" title="agent 推荐项">推荐</span>}
              {o.description && <span className="ask-desc">{o.description}</span>}
            </span>
          </button>
        );
      })}
      {selectedPreview && <pre className="ask-preview" data-testid={`ask-preview-${qi}`}>{selectedPreview}</pre>}
      {!disabled && (
        <button type="button" className={`ask-opt${d.other ? " on" : ""}`} aria-pressed={d.other}
          onClick={() => update(patchPickOther(d))}>
          <span aria-hidden="true" className="ask-mark" />其他…
        </button>
      )}
      {!disabled && d.other && (
        <textarea rows={2} aria-label={`${q.question} 自定义答案`} placeholder="自定义答案…"
          value={d.text} onChange={(e) => update({ ...d, text: e.target.value })} />
      )}
      {!disabled && total > 1 && (
        <div className="ask-notes-row">
          <span className="ask-notes-label">备注</span>
          <input value={d.notes} aria-label={`${q.question} 备注`} placeholder="可选，随答案一并发给 agent"
            onChange={(e) => update({ ...d, notes: e.target.value })} />
        </div>
      )}
    </div>
  );
}

export function AskCard({ ask, agentName, questions, detail, onApprove, approveError, submitError,
  onAnswer, onDismiss, onCollapse, onCancel, onRegenerate, drafts: controlledDrafts, onDraftChange }: AskCardProps) {
  // 统一走结构化 questions 渲染：内核 questions > 旧 questions prop > ask 单题包装
  const qs: AskQuestionView[] = asQuestions(
    ask.questions ?? (questions as AskQuestionView[] | undefined),
    ask.question,
    ask.options ?? [],
    ask.multiSelect,
  );
  // 草稿：受控模式（AskList 持有）或组件内自持；旧接口 onAnswer(onRegenerate) 保持不变
  const [inner, setInner] = useState<AskDrafts>(() => Object.fromEntries(qs.map((_, i) => [i, { selected: [], other: false, text: "", notes: "" }])));
  const drafts = controlledDrafts ?? inner;
  const updateDraft = (i: number, d: AskDrafts[number]) => {
    if (controlledDrafts) onDraftChange?.({ ...controlledDrafts, [i]: d });
    else setInner((prev) => ({ ...prev, [i]: d }));
  };
  const identity = <span>{agentName || "Agent"} 请你确认</span>;
  const collapse = onCollapse && <button type="button" className="ask-collapse" onClick={onCollapse}>收起</button>;
  const readOnly = Boolean(ask.expired || ask.cancelled);
  const detailItems = detail?.items ?? [];
  const terminal = detail?.state ? TERMINAL_STATES.has(detail.state) : false;
  const approved = Boolean(detail?.approved);
  const stateExpired = detail?.state === "expired";
  const showApprove = Boolean(ask.recordId) && detailItems.length > 0 && !ask.cancelled
    && (approved ? (!terminal || stateExpired) : (!readOnly && !terminal));
  const showList = Boolean(ask.recordId) && detailItems.length > 0 && !ask.cancelled;
  // 键盘流提示只在首题展示一次（多题卡片不重复刷屏）
  const [kbdSeen, setKbdSeen] = useState(false);
  useEffect(() => { if (!kbdSeen) return; }, [kbdSeen]); // 保留占位避免条件 hook lint 误报

  // 提交：草稿 → 文本答案（buildReply 由列表层调用协议层完成；这里从受控/内部草稿组装）
  const buildReply = (): string | null => {
    const parts: string[] = [];
    for (let i = 0; i < qs.length; i++) {
      const d = drafts[i] ?? { selected: [], other: false, text: "", notes: "" };
      const main = d.other ? d.text.trim() : d.selected.filter(Boolean).join("、");
      if (!main) return null;
      const body = d.notes.trim() ? `${main}（备注：${d.notes.trim()}）` : main;
      parts.push(qs.length === 1 ? body : `Q${i + 1}·${qs[i].question}：${body}`);
    }
    return parts.join("\n");
  };
  const complete = buildReply() !== null;
  const submit = () => { const r = buildReply(); if (r !== null) onAnswer(r); };

  // 键盘流：容器聚焦时 1-4 选首题未完成题的选项、Enter 提交、Esc 收起。
  // 不抢焦点（免打扰）：仅在用户点击/Tab 进入卡片后生效；textarea/input 内的按键不劫持。
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (readOnly || showList) return;
    const tag = (e.target as HTMLElement).tagName;
    if (tag === "TEXTAREA" || tag === "INPUT") return;
    const firstOpen = qs.findIndex((_, i) => {
      const d = drafts[i] ?? { selected: [], other: false, text: "", notes: "" };
      return !(d.other ? d.text.trim() : d.selected.length);
    });
    const target = firstOpen === -1 ? 0 : firstOpen;
    if (/^[1-9]$/.test(e.key)) {
      const idx = Number(e.key) - 1;
      const opts = qs[target]?.options ?? [];
      if (idx < opts.length) {
        setKbdSeen(true);
        updateDraft(target, patchPickOption(drafts[target] ?? { selected: [], other: false, text: "", notes: "" }, opts[idx].label, qs[target].multiSelect === true));
        e.preventDefault();
      }
    } else if (e.key === "Enter") {
      if (complete) { setKbdSeen(true); submit(); e.preventDefault(); }
    } else if (e.key === "Escape") {
      onCollapse?.();
    }
  };

  if (ask.stale) return (
    <article className="ask-card stale">
      <header>{identity}</header>
      <div className="ask-body">
        <div className="ask-q">{ask.question}</div>
        <span className="ask-expired-note" role="status">提问已失效（内核查无此问）</span>
      </div>
      <footer>
        {collapse}
        <button onClick={onDismiss}>关闭</button>
        <button className="primary" onClick={() => onRegenerate?.(ask.question)}>重新发起</button>
      </footer>
    </article>
  );

  return (
    <article className={`ask-card${ask.expired ? " expired" : ""}`} tabIndex={0} onKeyDown={onKeyDown} data-testid="ask-card">
      <header>
        {identity}
        {ask.expired && <em className="ask-expired-note">已超时，已按拒绝处理</em>}
        {ask.cancelled && <em className="ask-cancelled-note">已取消</em>}
      </header>
      <div className="ask-body">
        {qs.map((q, i) => (
          <div key={i}>
            {i === 0 && ask.detail && <pre className="ask-detail">{ask.detail}</pre>}
            {!showList && <QuestionFields q={q} qi={i} total={qs.length} draft={drafts[i]} disabled={readOnly}
              showKeyboardHint={i === 0 && qs.length <= 4}
              update={(d) => updateDraft(i, d)} />}
          </div>
        ))}
        {showList && (
          <ApproveBlock detail={detail!} approved={approved} showApprove={showApprove} approveError={approveError} onApprove={onApprove} />
        )}
        {!approved && !readOnly && ask.expiresAt !== undefined && <LegacyCountdown expiresAt={ask.expiresAt} />}
      </div>
      <footer>
        {collapse}
        {submitError && <span className="ask-submit-error" role="alert">{submitError}</span>}
        {readOnly || showList || !onCancel
          ? <button type="button" onClick={onDismiss}>关闭</button>
          : <button type="button" className="ask-cancel-btn" aria-label="取消本次提问" onClick={onCancel}>取消</button>}
        {showList && !approved && showApprove && onApprove && null /* 批准键已移入 ApproveBlock（风险分级按钮文案） */}
        {!showList && !readOnly && (
          <button type="button" className="primary" disabled={!complete} onClick={submit}>提交</button>
        )}
      </footer>
    </article>
  );
}

// 只给仍带 expiresAt 的旧工具闸/插件计时，普通 ask_user 不倒计时。
function LegacyCountdown({ expiresAt }: { expiresAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const remain = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const pct = Math.min(100, Math.round((remain / 90) * 100));
  // 内联豁免：进度条宽度随倒计时剩余时间变化。
  return <div className="ask-countdown"><i style={{ width: `${pct}%` }}/>剩 {remain}s 自动拒绝</div>;
}
