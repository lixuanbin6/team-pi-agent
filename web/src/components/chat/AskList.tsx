import { useState } from "react";
import { api } from "../../api";
import { authName, useAuth } from "../../stores/auth";
import { AskCard, type AskCardAsk } from "./AskCard";
import type { AskItem, useAskFeed } from "./useAskFeed";
import { useDecisionDetail } from "./useDecisionDetail";

type Feed = ReturnType<typeof useAskFeed>;
type Props = { feed: Feed; onRegenerate: (question: string) => void };

function QuestionCard({ ask, feed, onRegenerate }: Props & { ask: AskItem }) {
  const operator = useAuth(s => s.operator);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const dismiss = () => feed.dismiss(ask.id);
  const submit = async (answer?: string) => {
    if (sending) return;
    setSending(true);
    setError("");
    const by = operator || authName() || "user"; // 单人模式沿用 POST /ask 的记录身份
    try {
      if (!ask.recordId) await api("/ask", { id: ask.id, answer });
      else if (answer !== undefined) await api(`/decisions/${encodeURIComponent(ask.recordId)}/answers`, { by, values: { answer } });
      // 实时取消需同时解除 agent 等待；历史卡没有内存句柄。
      else if (ask.askId) await api("/ask", { id: ask.askId, answer: "__cancel__" });
      else await api(`/decisions/${encodeURIComponent(ask.recordId)}/cancel`, { by });
      dismiss();
    } catch (err) {
      setError((err as Error).message || "提交失败，请重试");
      if (ask.recordId) void feed.reload();
    } finally { setSending(false); }
  };
  return <fieldset className="ask-entry" aria-label={ask.question} disabled={sending}>
    <AskCard ask={ask} onDismiss={dismiss} onAnswer={submit}
      onCancel={ask.recordId ? () => submit() : undefined}
      onRegenerate={text => { dismiss(); onRegenerate(text); }} />
    {error && !ask.stale && <div className="ask-submit-error" role="alert">{error}</div>}
  </fieldset>;
}

function ProposalCard({ ask, feed }: { ask: AskCardAsk; feed: Feed }) {
  const { detail, approveError, approve } = useDecisionDetail(ask.recordId);
  if (!detail?.items?.length) return null;
  return <div role="group" aria-label={ask.question}>
    <AskCard ask={ask} detail={detail} approveError={approveError} onApprove={approve}
      onDismiss={() => feed.dismiss(detail.id)} onAnswer={() => {}} />
  </div>;
}

export function AskList({ feed, onRegenerate }: Props) {
  if (!feed.askItems.length && !feed.proposals.length) return null;
  return <section className="ask-list" aria-label="待确认卡片">
    {feed.askItems.map(item => <QuestionCard key={item.id} ask={item} feed={feed} onRegenerate={onRegenerate} />)}
    {feed.proposals.map(item => <ProposalCard key={item.recordId} ask={item} feed={feed} />)}
  </section>;
}
