// AskDock 停靠区（2026-12-17 一次到位改造，对齐 Wa-PiAgent AskDock 交互模型）：
// - 展开态：卡片叠放（AskCard），草稿由本层按 ask id 持有（收起/展开/切题不丢）
// - 折叠态：单问 = QuickBar 单行便签（内嵌选项 chip + ✓ 提交 + ↑ 展开）；
//           多卡/多题/提案 = 计数徽标 + 「N 项待确认」 + ↑
// - 展开/折叠状态持久化 localStorage；回执留痕（已答历史）按会话内存保留
// - 免打扰：新卡静默入列，无弹跳动画、不抢焦点
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { authName, useAuth } from "../../stores/auth";
import { AskCard, type AskCardAsk } from "./AskCard";
import { allAnswered, buildReplyFromDraft, patchPickOption, asQuestions } from "./ask-protocol";
import type { AskDrafts } from "./ask-protocol";
import type { AskItem, useAskFeed } from "./useAskFeed";
import { useDecisionDetail } from "./useDecisionDetail";

type Feed = ReturnType<typeof useAskFeed>;
type Props = { feed: Feed; agentName?: string; onRegenerate: (question: string) => void; sessionKey?: string };

// ---------- 折叠状态持久化（localStorage，切会话/刷新恢复） ----------
const EXPANDED_KEY = "team-pi:ask-dock-expanded";
function loadExpanded(): boolean {
  try { return localStorage.getItem(EXPANDED_KEY) !== "0"; } catch { return true; }
}
function saveExpanded(v: boolean): void {
  try { localStorage.setItem(EXPANDED_KEY, v ? "1" : "0"); } catch { /* 静默降级 */ }
}

// ---------- 回执留痕（已答历史，按会话内存保留；点开可回看完整问答） ----------
export interface AskReceipt { question: string; answer: string; at: number }
const receiptsBySession = new Map<string, AskReceipt[]>();
const pushReceipt = (sessionKey: string, r: AskReceipt) => {
  const list = receiptsBySession.get(sessionKey) ?? [];
  list.unshift(r);
  receiptsBySession.set(sessionKey, list.slice(0, 20)); // 上限 20 条防增长
};

const RECEIPT_TTL_MS = 6000; // 回执条展示窗口：答完即知结果，6 秒后自动淡出（不常驻占位）

function ReceiptsBar({ sessionKey }: { sessionKey: string }) {
  const receipts = receiptsBySession.get(sessionKey) ?? [];
  const [open, setOpen] = useState(false);
  // 最新一条回执的时间戳作为 key：新回执出现时重置计时器（连续作答时窗口顺延）
  const latestAt = receipts[0]?.at ?? 0;
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!latestAt) return;
    setExpired(false);
    const timer = setTimeout(() => setExpired(true), RECEIPT_TTL_MS);
    return () => clearTimeout(timer);
  }, [latestAt]);
  if (receipts.length === 0 || expired) return null;
  const latest = receipts[0];
  const time = new Date(latest.at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return (
    <div className="ask-receipts">
      <button type="button" className="ask-receipt-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="ask-receipt-ok">✓</span>
        <span className="ask-receipt-answer">{latest.answer.length > 40 ? `${latest.answer.slice(0, 40)}…` : latest.answer}</span>
        <span className="ask-receipt-time">{time}</span>
        {receipts.length > 1 && <span className="ask-receipt-count">{receipts.length}</span>}
        <span className="ask-receipt-caret">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <ul className="ask-receipt-list">
          {receipts.map((r, i) => (
            <li key={`${r.at}-${i}`}>
              <div className="ask-receipt-q">{r.question}</div>
              <div className="ask-receipt-a">✓ {r.answer}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------- 草稿共享层（wa AskDock 模式 + B 期·刷新持久化） ----------
// 草稿按 sessionKey 隔离持久化 localStorage（team-pi:ask-drafts:<sessionKey>）：
// 刷新/重开浏览器后重填成本高的自由答案不丢；ask 终结后 prune 同步清理存储防无界增长。
const draftsStorageKey = (sessionKey: string) => `team-pi:ask-drafts:${sessionKey}`;
type DraftsByAsk = Record<string, AskDrafts>;
const loadDrafts = (sessionKey: string): DraftsByAsk => {
  try { return JSON.parse(localStorage.getItem(draftsStorageKey(sessionKey)) ?? "{}") as DraftsByAsk; }
  catch { return {}; }
};
const persistDrafts = (sessionKey: string, byAsk: DraftsByAsk) => {
  try {
    if (Object.keys(byAsk).length === 0) localStorage.removeItem(draftsStorageKey(sessionKey));
    else localStorage.setItem(draftsStorageKey(sessionKey), JSON.stringify(byAsk));
  } catch { /* 存储不可用时静默降级为内存级 */ }
};
function useDraftsStore(sessionKey: string) {
  const [byAsk, setByAsk] = useState<DraftsByAsk>(() => loadDrafts(sessionKey));
  // 切会话：重载该会话的持久化草稿
  useEffect(() => { setByAsk(loadDrafts(sessionKey)); }, [sessionKey]);
  // ask 消失后回收草稿，避免无界增长
  const prune = useCallback((aliveIds: string[]) => {
    setByAsk((prev) => {
      const keptEntries = Object.entries(prev).filter(([id]) => aliveIds.includes(id));
      if (keptEntries.length === Object.keys(prev).length) return prev;
      const next = Object.fromEntries(keptEntries);
      persistDrafts(sessionKey, next);
      return next;
    });
  }, [sessionKey]);
  // 未编辑的题即时计算默认（无选项 → 预选「其他」自由输入；选项后到自动退出版）；
  // 已编辑的题固定为编辑值（自由答案不丢）。复刻旧版 edited[i] ?? 默认 语义。
  const draftsFor = (a: AskItem): AskDrafts => {
    const qs = asQuestions(a.questions, a.question, a.options ?? [], a.multiSelect);
    const edited = byAsk[a.recordId ?? a.id] ?? {};
    return Object.fromEntries(qs.map((q, i) => [i, edited[i] ?? { selected: [], other: !q.options?.length, text: "", notes: "" }]));
  };
  const save = (id: string, d: AskDrafts) => setByAsk((prev) => {
    const next = { ...prev, [id]: d };
    persistDrafts(sessionKey, next);
    return next;
  });
  return { draftsFor, save, prune };
}

// ---------- 提交路径（问题卡）：保持内核字符串契约 ----------
function useQuestionSubmit(feed: Feed, sessionKey: string) {
  const operator = useAuth(s => s.operator);
  const [errorFor, setErrorFor] = useState<{ id: string; message: string } | null>(null);
  const submit = async (ask: AskItem, answer?: string) => {
    if (errorFor && errorFor.id === ask.id && errorFor.message === "sending") return;
    setErrorFor({ id: ask.id, message: "sending" });
    const by = operator || authName() || "user"; // 单人模式沿用 POST /ask 的记录身份
    try {
      if (!ask.recordId) await api("/ask", { id: ask.id, answer });
      else if (answer !== undefined) await api(`/decisions/${encodeURIComponent(ask.recordId)}/answers`, { by, values: { answer } });
      else await api(`/decisions/${encodeURIComponent(ask.recordId)}/cancel`, { by });
      // 回执留痕（仅真实回答；取消不记）
      if (answer !== undefined && sessionKey) {
        pushReceipt(sessionKey, { question: ask.question, answer, at: Date.now() });
      }
      feed.dismiss(ask.id);
      setErrorFor(null);
    } catch (err) {
      setErrorFor({ id: ask.id, message: (err as Error).message || "提交失败，请重试" });
      if (ask.recordId) void feed.reload();
    }
  };
  return { submit, errorFor };
}

function QuestionCard({ ask, feedDismiss, agentName, onCollapse, onRegenerate, drafts, onDraftChange,
  submit, errorFor }: CardActions & {
    ask: AskItem; drafts: AskDrafts; onDraftChange: (d: AskDrafts) => void;
    feedDismiss: (id: string) => void;
    onRegenerate: (question: string) => void;
    submit: (ask: AskItem, answer?: string) => Promise<void>;
    errorFor: { id: string; message: string } | null;
  }) {
  return <fieldset className="ask-entry" aria-label={ask.question} disabled={false}>
    <AskCard ask={ask} agentName={agentName} onCollapse={onCollapse} drafts={drafts} onDraftChange={onDraftChange}
      onDismiss={() => feedDismiss(ask.id)} onAnswer={(a) => submit(ask, a)}
      submitError={errorFor?.id === ask.id && errorFor.message !== "sending" ? errorFor.message : ""}
      onCancel={() => submit(ask, ask.recordId ? undefined : "__cancel__")}
      onRegenerate={text => { feedDismiss(ask.id); onRegenerate(text); }} />
  </fieldset>;
}

type CardActions = { onCollapse: () => void; agentName?: string };

function ProposalCard({ ask, feed, agentName, onCollapse }: CardActions & { ask: AskCardAsk; feed: Feed }) {
  const { detail, approveError, approve } = useDecisionDetail(ask.recordId);
  if (!detail?.items?.length) return null;
  return <div role="group" aria-label={ask.question}>
    <AskCard ask={ask} agentName={agentName} onCollapse={onCollapse} detail={detail} approveError={approveError} onApprove={approve}
      onDismiss={() => feed.dismiss(detail.id)} onAnswer={() => {}} />
  </div>;
}

// ---------- 折叠态：单行便签（内嵌首题选项 chip + ✓ 提交 + ↑ 展开；选项溢出横向滚动） ----------
function QuickBar({ ask, drafts, onDraftChange, onSubmit, allDone, onExpand, stale }: {
  ask: AskItem; drafts: AskDrafts; onDraftChange: (d: AskDrafts) => void;
  onSubmit: () => void; allDone: boolean; onExpand: () => void; stale?: boolean;
}) {
  const qs = asQuestions(ask.questions, ask.question, ask.options ?? [], ask.multiSelect);
  const first = qs[0];
  const [error, setError] = useState("");
  const submit = async () => {
    if (!allDone) return;
    try { setError(""); await onSubmit(); } catch (e) { setError((e as Error).message || "提交失败"); }
  };
  return (
    <div className="ask-quickbar" data-testid="ask-quickbar" aria-label={first?.question}>
      <span className="ask-quickbar-label">{first?.question.length > 24 ? `${first.question.slice(0, 24)}…` : first?.question}</span>
      <div className="ask-quickbar-chips">
        {first?.options?.map((o, oi) => {
          const checked = !drafts[0]?.other && drafts[0]?.selected.includes(o.label);
          const recommended = first.recommended === oi;
          return (
            <button key={oi} type="button" disabled={stale}
              className={`ask-chip${checked ? " on" : ""}${recommended ? " recommended" : ""}`}
              aria-pressed={checked}
              onClick={() => onDraftChange({ ...drafts, 0: patchPickOption(drafts[0] ?? { selected: [], other: false, text: "", notes: "" }, o.label, first.multiSelect === true) })}>
              {o.label}
            </button>
          );
        })}
      </div>
      {error && <span className="ask-quickbar-error" role="alert">{error}</span>}
      <button type="button" className="ask-quickbar-submit" aria-label="提交回答" disabled={!allDone || stale} onClick={submit}>✓</button>
      <button type="button" className="ask-quickbar-expand" aria-label="展开详情" onClick={onExpand}>↑</button>
    </div>
  );
}

export function AskList(props: Props) {
  const { feed, sessionKey } = props;
  const questionItems = feed.askItems;
  const count = questionItems.length + feed.proposals.length;
  const [expanded, setExpanded] = useState(loadExpanded);
  const setExpandedPersist = (v: boolean) => { saveExpanded(v); setExpanded(v); };
  const { draftsFor, save, prune } = useDraftsStore(sessionKey ?? "");
  const { submit, errorFor } = useQuestionSubmit(feed, sessionKey ?? "");
  const aliveIds = useMemo(() => questionItems.map(q => q.recordId ?? q.id), [questionItems]);
  useEffect(() => { prune(aliveIds); }, [aliveIds, prune]);

  if (!count && !(sessionKey && (receiptsBySession.get(sessionKey)?.length ?? 0))) return null;

  // 折叠态判定（wa 规则）：恰好 1 张问题卡且单题带预设选项 → QuickBar；其余场景计数便签。
  // 提案卡（批准清单）信息密度高，折叠一律走计数便签，避免便签里塞清单。
  const single = questionItems.length === 1 && feed.proposals.length === 0
    ? asQuestions(questionItems[0].questions, questionItems[0].question, questionItems[0].options ?? [], questionItems[0].multiSelect)
    : null;
  const quickBarEligible = single !== null && (single[0]?.options?.length ?? 0) >= 2;
  const quickAsk = quickBarEligible ? questionItems[0] : null;
  const quickDrafts = quickAsk ? draftsFor(quickAsk) : null;
  const quickReply = quickAsk && quickDrafts ? buildReplyFromDraft(single!, quickDrafts) : null;

  const submitQuick = async () => {
    if (!quickAsk || !quickReply) return;
    await submit(quickAsk, quickReply);
  };

  return (
    <div className="ask-dock" data-testid="ask-dock">
      <section className="ask-list" aria-label="待确认卡片" hidden={!expanded}>
        {questionItems.map(item => {
          const id = item.recordId ?? item.id;
          return <QuestionCard key={id} ask={item} agentName={props.agentName}
            feedDismiss={(x) => feed.dismiss(x)}
            onCollapse={() => setExpandedPersist(false)} onRegenerate={props.onRegenerate}
            drafts={draftsFor(item)} onDraftChange={(d) => save(id, d)}
            submit={submit} errorFor={errorFor} />;
        })}
        {feed.proposals.map(item => <ProposalCard key={item.recordId} ask={item} feed={feed} agentName={props.agentName}
          onCollapse={() => setExpandedPersist(false)} />)}
        {sessionKey && <ReceiptsBar sessionKey={sessionKey} />}
      </section>
      {!expanded && (quickAsk && quickDrafts ? (
        <QuickBar ask={quickAsk} drafts={quickDrafts}
          onDraftChange={(d) => save(quickAsk.recordId ?? quickAsk.id, d)}
          onSubmit={submitQuick} allDone={quickReply !== null && allAnswered(single!, quickDrafts)}
          onExpand={() => setExpandedPersist(true)} stale={Boolean(quickAsk.stale || quickAsk.expired)} />
      ) : count > 0 ? (
        <button type="button" className="ask-quick-bar" aria-expanded={false} onClick={() => setExpandedPersist(true)}>
          <span>{count} 项待确认</span><span>展开</span>
        </button>
      ) : null)}
      {errorFor?.message === "sending" && <span className="sr-only" aria-live="polite">提交中</span>}
    </div>
  );
}
