import { useState } from "react";
import { api } from "../../api";
import { authName, useAuth } from "../../stores/auth";
import { AskCard, type AskCardAsk } from "./AskCard";
import type { AskItem, useAskFeed } from "./useAskFeed";
import { useDecisionDetail } from "./useDecisionDetail";

type Feed = ReturnType<typeof useAskFeed>;
type Props = { feed: Feed; agentName?: string; onRegenerate: (question: string) => void };

type CardActions = { onCollapse: () => void; agentName?: string };

function QuestionCard({ ask, feed, onRegenerate, agentName, onCollapse }: Props & CardActions & { ask: AskItem }) {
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
      else await api(`/decisions/${encodeURIComponent(ask.recordId)}/cancel`, { by });
      dismiss();
    } catch (err) {
      setError((err as Error).message || "提交失败，请重试");
      if (ask.recordId) void feed.reload();
    } finally { setSending(false); }
  };
  return <fieldset className="ask-entry" aria-label={ask.question} disabled={sending}>
    <AskCard ask={ask} agentName={agentName} onCollapse={onCollapse} onDismiss={dismiss} onAnswer={submit}
      submitError={error} onCancel={() => submit(ask.recordId ? undefined : "__cancel__")}
      onRegenerate={text => { dismiss(); onRegenerate(text); }} />
  </fieldset>;
}

function ProposalCard({ ask, feed, agentName, onCollapse }: CardActions & { ask: AskCardAsk; feed: Feed }) {
  const { detail, approveError, approve } = useDecisionDetail(ask.recordId);
  if (!detail?.items?.length) return null;
  return <div role="group" aria-label={ask.question}>
    <AskCard ask={ask} agentName={agentName} onCollapse={onCollapse} detail={detail} approveError={approveError} onApprove={approve}
      onDismiss={() => feed.dismiss(detail.id)} onAnswer={() => {}} />
  </div>;
}

export function AskList(props: Props) {
  const { feed } = props;
  const count = feed.askItems.length + feed.proposals.length;
  if (!count) return null;
  return <AskDock {...props} count={count} />;
}

function AskDock({ feed, onRegenerate, agentName, count }: Props & { count: number }) {
  const [collapsed, setCollapsed] = useState(false);
  const collapse = () => setCollapsed(true);
  // 只隐藏浮层，不卸载卡片：保留草稿、提交中状态和逐卡错误。
  return <div className="ask-dock">
    <section className="ask-list" aria-label="待确认卡片" hidden={collapsed}>
      {feed.askItems.map(item => <QuestionCard key={item.recordId ?? item.id} ask={item} feed={feed} agentName={agentName}
        onCollapse={collapse} onRegenerate={onRegenerate} />)}
      {feed.proposals.map(item => <ProposalCard key={item.recordId} ask={item} feed={feed} agentName={agentName} onCollapse={collapse} />)}
    </section>
    {collapsed && <button type="button" className="ask-quick-bar" aria-expanded={false} onClick={() => setCollapsed(false)}>
      <span>{count} 项确认卡片</span><span>展开</span>
    </button>}
  </div>;
}
