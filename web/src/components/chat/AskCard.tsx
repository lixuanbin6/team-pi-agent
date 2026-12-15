// AskCard.tsx — 公共提问卡（统一决策阶段二·任务 6）：Chat/ConvsPage 重复块抽取
// 纯受控组件：props 进、回调出，不发任何请求（api 调用留在页面层）。
// 决策接入：ask.recordId 存在且记录已取消（cancelled）时整卡只读——取消不继续。
import { useState } from "react";

export interface AskCardAsk {
  id: string;
  question: string;
  options: string[];
  detail?: string;
  expiresAt?: number;
  expired?: boolean;
  recordId?: string;
  cancelled?: boolean; // 决策记录已取消 → 整卡只读（选项禁用、无输入行、徽标）
}

export interface AskCardProps {
  ask: AskCardAsk;
  /** 多问预留：优先于 ask.question 渲染（单问流程不传） */
  questions?: Array<{ question: string; options?: string[] }>;
  onAnswer: (answer: string) => void;
  onDismiss: () => void;
  /** 显式取消：recordId 存在时由页面发 __cancel__（终止决策记录，非仅收起卡片）；缺省则 onDismiss 仅收起 */
  onCancel?: () => void;
}

export function AskCard({ ask, questions, onAnswer, onDismiss, onCancel }: AskCardProps) {
  const [text, setText] = useState("");
  const qs = questions ?? [{ question: ask.question, options: ask.options }];
  const readOnly = Boolean(ask.expired || ask.cancelled);
  const submit = () => {
    const v = text.trim();
    if (!v) return;
    onAnswer(v);
    setText("");
  };
  return (
    <div className={`gate-float ask-card${ask.expired ? " expired" : ""}${ask.cancelled ? " cancelled" : ""}`} style={{ bottom: 64 }}>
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
      {!readOnly && ask.expiresAt !== undefined && (() => {
        const remain = Math.max(0, Math.ceil(((ask.expiresAt as number) - Date.now()) / 1000));
        const pct = Math.max(0, Math.min(100, Math.round((remain / 90) * 100)));
        return <div className="ask-countdown" title="90 秒内不答复将自动按拒绝处理"><i style={{ width: pct + "%" }}/>剩 {remain}s 自动拒绝</div>;
      })()}
      {!ask.expired && qs.length === 1 && qs[0].options && qs[0].options.length > 0 && (
        <div className="ask-opts">
          {qs[0].options.map((o) => (
            <button key={o} className="ask-opt" disabled={ask.cancelled} onClick={() => onAnswer(o)}>{o}</button>
          ))}
        </div>
      )}
      {!readOnly && (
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
    </div>
  );
}
