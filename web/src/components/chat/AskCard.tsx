// 表单只持有草稿；提交、取消及批准由列表接线。
import { useEffect, useState } from "react";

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
}

type Draft = { selected: string[]; other: boolean; text: string };

function QuestionFields({ question, draft, update, disabled }: {
  question: Question; draft: Draft; update: (draft: Draft) => void; disabled: boolean;
}) {
  const multi = question.multiSelect;
  function select(label: string) {
    const selected = new Set(multi ? draft.selected : []);
    if (!draft.other && selected.has(label)) selected.delete(label);
    else selected.add(label);
    update({ ...draft, selected: [...selected], other: false });
  }
  return <>
    {question.options?.map((option, index) => {
      const { label, description } = typeof option === "string" ? { label: option } : option;
      const checked = !draft.other && draft.selected.includes(label);
      return <button type="button" className="ask-opt" key={index} aria-pressed={checked}
        disabled={disabled} onClick={() => select(label)}>
        <span aria-hidden="true" className={multi ? "ask-mark multi" : "ask-mark"} />
        <span>{label}{description && <span className="ask-desc">{description}</span>}</span>
      </button>;
    })}
    {!disabled && <button type="button" className="ask-opt" aria-pressed={draft.other}
      onClick={() => update({ ...draft, other: true })}>
      <span aria-hidden="true" className="ask-mark" />其他…
    </button>}
    {!disabled && draft.other && <textarea rows={2} aria-label={`${question.question} 自定义答案`}
      placeholder="自定义答案…" value={draft.text} onChange={e => update({ ...draft, text: e.target.value })} />}
  </>;
}

export function AskCard({ ask, agentName, questions, detail, onApprove, approveError, submitError,
  onAnswer, onDismiss, onCollapse, onCancel, onRegenerate }: AskCardProps) {
  const qs: Question[] = questions?.length ? questions : [ask];
  // 没有预设选项的历史问题直接进入自由输入；普通选项和「其他」分别保留草稿。
  // 记录可能早于携带选项的 ask 帧到达；只存已编辑的题，未编辑题随选项更新默认态。
  const [edited, setEdited] = useState<Partial<Record<number, Draft>>>({});
  const drafts = qs.map((q, i) => edited[i] ?? { selected: [], other: !q.options?.length, text: "" });
  const answers = drafts.map(d => d.other ? d.text.trim() : d.selected.join("、"));
  const complete = answers.every(Boolean);
  // 现有桥只收一个字符串；单题不包装，保留工具闸依赖的精确字面量。
  const submit = () => onAnswer(qs.length === 1 ? answers[0] : qs.map((q, i) => `${q.question}：${answers[i]}`).join("\n"));
  const collapse = onCollapse && <button type="button" className="ask-collapse" onClick={onCollapse}>收起</button>;
  const identity = <span>{agentName || "Agent"} 请你确认</span>;
  if (ask.stale) return (
    <article className="ask-card stale">
      <header>{identity}</header>
      <div className="ask-body">
        <div className="ask-q">{ask.question}</div>
        <span className="ask-expired-note" role="status">提问已过期</span>
      </div>
      <footer>
        {collapse}
        <button onClick={onDismiss}>关闭</button>
        <button className="primary" onClick={() => onRegenerate?.(ask.question)}>重新发起</button>
      </footer>
    </article>
  );
  const readOnly = Boolean(ask.expired || ask.cancelled);
  const detailItems = detail?.items ?? [];
  const terminal = detail?.state ? TERMINAL_STATES.has(detail.state) : false;
  const approved = Boolean(detail?.approved);
  const stateExpired = detail?.state === "expired";
  // 修复循环第 1 轮·裁决①：ask 期限（桥窗/deadline）与批准执行窗（30min）是两个时钟——
  // 批准后批次耗时超过 ask 期限时（ask.expired / state=expired），批准态不得随 expired 消失：
  // approved 仅豁免 expired 的隐藏闸（readOnly/终态两处）；cancelled 与其余终态（done/failed/verify）仍隐藏。
  const showApprove = Boolean(ask.recordId) && detailItems.length > 0 && !ask.cancelled
    && (approved ? (!terminal || stateExpired) : (!readOnly && !terminal));
  // 终审 C1：明细/结果区（note/MR 链接/失败原因）在终态也必须可见——批准按钮才受 showApprove 管控
  const showList = Boolean(ask.recordId) && detailItems.length > 0 && !ask.cancelled;
  const pendingIds = detailItems.filter((x) => x.status === "pending").map((x) => x.itemId);
  return (
    <article className={`ask-card${ask.expired ? " expired" : ""}`}>
      <header>
        {identity}
        {ask.expired && <em className="ask-expired-note">已超时，已按拒绝处理</em>}
        {ask.cancelled && <em className="ask-cancelled-note">已取消</em>}
      </header>
      <div className="ask-body">
        {qs.map((q, i) => (
          <div key={i} className="ask-question">
            <div className="ask-q">{qs.length > 1 && <b>{i + 1}. </b>}{q.question}</div>
            {i === 0 && ask.detail && <pre className="ask-detail">{ask.detail}</pre>}
            {!showList && !ask.expired && <QuestionFields question={q} draft={drafts[i]} disabled={readOnly}
              update={next => setEdited(prev => ({ ...prev, [i]: next }))} />}
          </div>
        ))}
        {showList && (
          <div className="ask-approve">
            <ul className="ask-approve-list">
              {detailItems.map((x) => {
                const hint = x.payloadHint;
                const commits = hint?.commits ?? [];
                const files = hint?.files ?? [];
                return (
                <li key={x.itemId}>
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
            {!approved && showApprove && approveError && <div role="alert" className="ask-approve-error">{approveError}</div>}
          </div>
        )}
        {!approved && !readOnly && ask.expiresAt !== undefined && <LegacyCountdown expiresAt={ask.expiresAt} />}
      </div>
      <footer>
        {collapse}
        {submitError && <span className="ask-submit-error" role="alert">{submitError}</span>}
        {readOnly || showList || !onCancel
          ? <button type="button" onClick={onDismiss}>关闭</button>
          : <button type="button" className="ask-cancel-btn" aria-label="取消本次提问" onClick={onCancel}>取消</button>}
        {showList && !approved && showApprove && onApprove && (
          <button className="ask-approve-btn" disabled={!pendingIds.length} onClick={() => onApprove(pendingIds)}>批准清单</button>
        )}
        {!showList && !readOnly && <button type="button" className="primary" disabled={!complete} onClick={submit}>提交</button>}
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
  return <div className="ask-countdown"><i style={{ width: pct + "%" }}/>剩 {remain}s 自动拒绝</div>;
}
