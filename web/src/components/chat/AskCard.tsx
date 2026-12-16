// AskCard.tsx — 公共提问卡（统一决策阶段二·任务 6）：Chat/ConvsPage 重复块抽取
// 纯受控组件：props 进、回调出，不发任何请求（api 调用留在页面层）。
// 决策接入：ask.recordId 存在且记录已取消（cancelled）时整卡只读——取消不继续。
// 阶段三·任务 3：批准清单态——recordId 存在且详情 items 非空时渲染逐项清单 +「批准清单」按钮
// （onApprove(pending itemIds) 回调给页面发 approve）；已批准（approved）渲染「已批准，执行中」
// 不重复出按钮；cancelled/终态（state ∈ done/failed/verify/expired）不显示；approveError 透传后端文案。
import { useEffect, useState } from "react";

export interface AskCardAsk {
  id: string;
  question: string;
  options: string[];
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
  /** 多问预留：优先于 ask.question 渲染（单问流程不传） */
  questions?: Array<{ question: string; options?: string[] }>;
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

export function AskCard({ ask, questions, detail, onApprove, approveError, onAnswer, onDismiss, onCollapse, onCancel, onRegenerate }: AskCardProps) {
  const [text, setText] = useState("");
  const collapse = onCollapse && <button type="button" onClick={onCollapse}>收起</button>;
  if (ask.stale) return (
    <div className="gate-float ask-card stale">
      <div className="gate-float-head">提问已过期</div>
      <div className="gate-float-body ask-q">{ask.question}</div>
      <div className="gate-float-actions">
        {collapse}
        <button onClick={onDismiss}>关闭</button>
        <button className="primary" onClick={() => onRegenerate?.(ask.question)}>重新发起</button>
      </div>
    </div>
  );
  const qs = questions ?? [{ question: ask.question, options: ask.options }];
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
  const submit = () => {
    const v = text.trim();
    if (!v) return;
    onAnswer(v);
    // 成功由列表收卡，失败保留原文。
  };
  return (
    <div className={`gate-float ask-card${ask.expired ? " expired" : ""}${ask.cancelled ? " cancelled" : ""}`}>
      <div className="gate-float-head">
        <span className="gate-dot" aria-hidden="true" />Agent 请你确认
        {ask.expired && <em className="ask-expired-note">已超时，已按拒绝处理</em>}
        {ask.cancelled && <em className="ask-cancelled-note">已取消</em>}
        {!ask.cancelled && onCancel && ask.recordId && (
          <button className="ask-cancel-btn" aria-label="取消本次提问" onClick={onCancel}>取消</button>
        )}
        <button className="toast-x" aria-label="关闭" onClick={onDismiss}>×</button>
      </div>
      <div className="gate-float-body">
        {qs.map((q, i) => (
          <div key={i} className="ask-q" style={{ color: "var(--accent)", whiteSpace: "pre-wrap", marginBottom: qs.length > 1 ? 8 : 0 }}>
            {qs.length > 1 ? <b>{i + 1}. </b> : null}
            {q.question}
          </div>
        ))}
      </div>
      {ask.detail && <pre className="ask-detail">{ask.detail}</pre>}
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
          {detail?.approved
            ? <em className="ask-approved-note">已批准，执行中</em>
            : showApprove && onApprove && (
              <button className="ask-approve-btn" disabled={pendingIds.length === 0} onClick={() => onApprove(pendingIds)}>批准清单</button>
            )}
          {!detail?.approved && showApprove && approveError && <div className="ask-approve-error">{approveError}</div>}
        </div>
      )}
      {!approved && !readOnly && ask.expiresAt !== undefined && <LegacyCountdown expiresAt={ask.expiresAt} />}
      {!showList && !ask.expired && qs.length === 1 && qs[0].options && qs[0].options.length > 0 && (
        <div className="ask-opts">
          {qs[0].options.map((o) => (
            <button key={o} className="ask-opt" disabled={ask.cancelled} onClick={() => onAnswer(o)}>{o}</button>
          ))}
        </div>
      )}
      {/* 批准清单态：入口是「批准清单」按钮，自由输入行不渲染（答案≠授权） */}
      {!readOnly && !showList && (
        <div className="ask-input-row">
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="自定义答案…"
            onKeyDown={(e) => { if (e.key === "Enter" && text.trim()) submit(); }}
          />
          <button className="primary" disabled={!text.trim()} onClick={submit}>发送</button>
        </div>
      )}
      {collapse}
    </div>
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
