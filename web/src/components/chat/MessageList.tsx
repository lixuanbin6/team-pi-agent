// v8-P4 MessageList：消息流 + 阶段产物 + 计划卡 + live 区 + 本轮过程 + 队列卡
import type { RefObject } from "react";
import type { Ticket, Stage } from "../../model";
import type { PlanStep } from "../PlanCard";
import { PlanCard } from "../PlanCard";
import { STAGE_NAME } from "../../lib";
import { Bubble } from "./Bubble";

export interface MessageListProps {
  history: { who: string; text: string; image?: string }[];
  stageArts: { stage: string; verdict?: string; reply?: string; at: string }[];
  artExpanded: Record<string, boolean>;
  setArtExpanded: (fn: (m: Record<string, boolean>) => Record<string, boolean>) => void;
  ticket?: Ticket;
  plan: { title: string; steps: PlanStep[] } | null;
  busy: boolean;
  liveText: string;
  thinkBuf: string;
  liveTool: string;
  turnStartRef: RefObject<number>;
  processLog: { type: string; text: string; ts: number }[];
  msgsRef: RefObject<HTMLDivElement | null>;
  setAtBottom: (v: boolean) => void;
  queue: { id: string; text: string }[];
  setQueue: (fn: (q: { id: string; text: string }[]) => { id: string; text: string }[]) => void;
  role: string;
  onError: (m: string) => void;
  onSteer: (text: string, msgId: string) => void;
  onQueueMove: (i: number, msgId: string) => void;
  onQueueRemove: (msgId: string) => void;
}

export function MessageList(p: MessageListProps) {
  return <div className="messages" ref={p.msgsRef} onScroll={(e) => {
    const el = e.currentTarget;
    p.setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 60);
  }}>
    {!p.history.length && <div className="hero-empty"><b>从当前阶段继续</b><span>角色只能使用右侧列出的工具，cwd 已钉定。</span></div>}
    {p.stageArts.length > 0 && <div className="stage-arts">{p.stageArts.map((sa) => <details className="stage-art" key={sa.stage} open={sa.stage === p.ticket?.stage}>
      <summary>{sa.verdict ? <span className={`verdict-badge ${sa.verdict === "PASS" ? "pass" : "fail"}`}>{sa.verdict}</span> : "❏"} {STAGE_NAME[sa.stage as Stage] ?? sa.stage} 产物 <em>{new Date(sa.at).toLocaleString()}</em></summary>
      <pre>{p.artExpanded[sa.stage] ? (sa.reply ?? "") : (sa.reply ?? "").slice(0, 1500)}{(sa.reply ?? "").length > 1500 && <button className="art-expand" onClick={(e) => { e.stopPropagation(); p.setArtExpanded((m) => ({ ...m, [sa.stage]: !m[sa.stage] })); }}>{p.artExpanded[sa.stage] ? "收起" : "展开全文"}</button>}</pre>
    </details>)}</div>}
    {(() => {
      // 双卡去重：实时/恢复的计划卡在展示时，最后一条 assistant 消息里的 PLAN 块不再重复渲染成第二张卡
      let lastA = -1;
      for (let i = p.history.length - 1; i >= 0; i--) {
        const w = p.history[i]?.who;
        if (w !== "你" && w !== "user" && w !== "system") { lastA = i; break; }
      }
      return p.history.map((m, i) => <Bubble key={i} m={m} hidePlan={!!p.plan && i === lastA}/>);
    })()}
    {p.plan && <PlanCard title={p.plan.title || "执行计划"} steps={p.plan.steps}/>}
    {p.busy && <div className="live-block">
      {p.liveText && <div className="message"><strong>assistant</strong><pre>{p.liveText}▍</pre></div>}
      {(p.thinkBuf || p.liveTool) && <details open={!!p.liveText} className="think-box"><summary>{p.liveTool ? `工具 ${p.liveTool.split(" ")[0]}` : "思考中…"}</summary>{p.thinkBuf && <pre>{p.thinkBuf}</pre>}</details>}
      {!p.thinkBuf && !p.liveTool && !p.liveText && <div className="typing"><i/><i/><i/></div>}
      {p.busy && <span className="turn-elapsed">{(() => {
        const s = Math.floor((Date.now() - p.turnStartRef.current) / 1000);
        return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${Math.floor(s / 3600)} 小时 ${Math.floor(s % 3600 / 60)} 分`;
      })()}</span>}
    </div>}
    {!p.busy && p.processLog.length > 0 && <details className="think-box proc-box" open><summary>本轮过程（{p.processLog.length}）</summary><pre>{p.processLog.map((r) => `[${new Date(r.ts).toLocaleTimeString()}] ${r.type} ${r.text}`).join("\n")}</pre></details>}
    {p.queue.length > 0 && <div className="queue-card">
      <div className="queue-head"><span>⏳ 消息队列</span><em>{p.queue.length}</em></div>
      <div className="queue-list">{p.queue.map((qm, i) => <div className="queue-row" key={qm.id}>
        <i>{i + 1}</i>
        <span>{qm.text.slice(0, 40)}</span>
        <div className="queue-ops">
          <button className="steer-btn" title="立即插入当前对话（当前轮工具调用结束即送达，不等整个任务完成）" onClick={() => p.onSteer(qm.text, qm.id)}>⇥</button>
          <button title="移到最前" disabled={i === 0} onClick={() => p.onQueueMove(i, qm.id)}>↑</button>
          <button title="移除" aria-label={`移除排队消息 ${qm.id}`} onClick={() => p.onQueueRemove(qm.id)}>×</button>
        </div>
      </div>)}</div>
    </div>}
  </div>;
}
