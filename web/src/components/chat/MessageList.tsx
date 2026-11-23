// v8-P4 MessageList：消息流 + 阶段产物 + 计划卡 + live 区 + 本轮过程 + 队列卡
import { useRef, useState, type RefObject } from "react";
import type { Ticket, Stage } from "../../model";
import type { PlanStep } from "../PlanCard";
import { PlanCard, PlanDock } from "../PlanCard";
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
  queuePaused?: boolean;
  role: string;
  onError: (m: string) => void;
  onSteer: (text: string, msgId: string) => void;
  onQueueMove: (i: number, msgId: string) => void;
  onQueueRemove: (msgId: string) => void;
  onQueueRun: (msgId: string) => void;
  onQueueClear: () => void;
}

export function MessageList(p: MessageListProps) {
  // 队列卡全文：默认夹两行，点文本展开/收起；插话/立即始终用原文（后端已不截断）
  const [qx, setQx] = useState<Record<string, boolean>>({});
  // 计划卡本体随流滚动；顶部 dock 常驻显示进度，点击跳回声明位置的卡
  const planBox = useRef<HTMLDivElement | null>(null);
  const jumpToPlan = () => planBox.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  return <div className="messages" ref={p.msgsRef} onScroll={(e) => {
    const el = e.currentTarget;
    p.setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 60);
  }}>
    {!p.history.length && <div className="hero-empty"><b>从当前阶段继续</b><span>角色只能使用右侧列出的工具，cwd 已钉定。</span></div>}
    {p.plan && <PlanDock title={p.plan.title || "执行计划"} steps={p.plan.steps} onJump={jumpToPlan}/>}
    {p.stageArts.length > 0 && <div className="stage-arts">{p.stageArts.map((sa) => <details className="stage-art" key={sa.stage} open={sa.stage === p.ticket?.stage}>
      <summary>{sa.verdict ? <span className={`verdict-badge ${sa.verdict === "PASS" ? "pass" : "fail"}`}>{sa.verdict}</span> : "❏"} {STAGE_NAME[sa.stage as Stage] ?? sa.stage} 产物 <em>{new Date(sa.at).toLocaleString()}</em></summary>
      <pre>{p.artExpanded[sa.stage] ? (sa.reply ?? "") : (sa.reply ?? "").slice(0, 1500)}{(sa.reply ?? "").length > 1500 && <button className="art-expand" onClick={(e) => { e.stopPropagation(); p.setArtExpanded((m) => ({ ...m, [sa.stage]: !m[sa.stage] })); }}>{p.artExpanded[sa.stage] ? "收起" : "展开全文"}</button>}</pre>
    </details>)}</div>}
    {(() => {
      // v11 M3 TurnSummary（对齐 Wa）：本轮（最后一条 user 之后）多段正文只显示最后一条，其余折进「过程输出 · N 条」
      let lastU = -1;
      for (let i = p.history.length - 1; i >= 0; i--) { const w = p.history[i]?.who; if (w === "你" || w === "user") { lastU = i; break; } }
      const tailIdx: number[] = [];
      for (let i = lastU + 1; i < p.history.length; i++) { const w = p.history[i]?.who; if (w && w !== "system") tailIdx.push(i); }
      const extras = tailIdx.slice(0, -1);
      const hide = (m: any) => !!p.plan && m.who !== "你" && m.who !== "user" && m.who !== "system";
      // plan 卡锚定在发起任务的用户消息之后（声明位置），不再固定在消息流最底部——长对话不用滚到底看进度
      const anchor = p.plan ? lastU + 1 : -1;
      const out: any[] = [];
      p.history.forEach((m, i) => {
        if (p.plan && i === anchor) out.push(
          <div className="plan-anchor" key={`plan-${i}`} ref={planBox}>
            <PlanCard title={p.plan.title || "执行计划"} steps={p.plan.steps}/>
          </div>
        );
        if (extras.includes(i)) return;
        if (i === tailIdx[tailIdx.length - 1] && extras.length) {
          out.push(<details className="proc-box turn-extra" key={`extra-${i}`}>
            <summary>过程输出 · {extras.length} 条（早前正文）</summary>
            {extras.map((j) => <Bubble key={j} m={p.history[j]} hidePlan={hide(p.history[j])}/>)}
          </details>);
        }
        out.push(<Bubble key={i} m={m} hidePlan={hide(m)}/>);
      });
      if (p.plan && anchor >= p.history.length) out.push(
        <div className="plan-anchor" key="plan-end" ref={planBox}>
          <PlanCard title={p.plan.title || "执行计划"} steps={p.plan.steps}/>
        </div>
      );
      return out;
    })()}
    {p.busy && <div className="live-block">
      {p.liveText && <div className="message"><strong>assistant</strong><pre>{p.liveText}▍</pre></div>}
      {(p.thinkBuf || p.liveTool) && <details open={!!p.liveText} className="think-box"><summary>{p.liveTool ? `工具 ${p.liveTool.split(" ")[0]}` : "思考中…"}</summary>{p.thinkBuf && <pre>{p.thinkBuf}</pre>}</details>}
      {!p.thinkBuf && !p.liveTool && !p.liveText && <div className="typing"><i/><i/><i/></div>}
      {p.busy && <span className="turn-elapsed">{(() => {
        const s = Math.floor((Date.now() - p.turnStartRef.current) / 1000);
        return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${Math.floor(s / 3600)} 小时 ${Math.floor(s % 3600 / 60)} 分`;
      })()}</span>}
    </div>}
    {!p.busy && p.processLog.length > 0 && (() => {
      // v11 M3 本轮时间线：按原始顺序 THINK→工具→正文；默认收起（精简），展开全时间线
      const TL: Record<string, string> = { tool: "工具", model: "模型", error: "错误", retry: "重试", plan: "计划", "yunxiao-sync": "云效", turn: "耗时" };
      const rows = [...p.processLog].sort((a, b) => a.ts - b.ts);
      return <details className="think-box proc-box"><summary>本轮过程 · {rows.length} 条（展开时间线）</summary>
        <div className="ptl">
          {rows.map((r, i) => <div className="ptl-row" key={i}><em>{new Date(r.ts).toLocaleTimeString()}</em><b>{TL[r.type] ?? r.type}</b><span>{r.text}</span></div>)}
        </div>
      </details>;
    })()}
    {p.queue.length > 0 && <div className="queue-card">
      <div className="queue-head"><span>⏳ 消息队列{p.queuePaused && <b className="queue-paused">已暂停——点 ⚡ 恢复</b>}</span><em>{p.queue.length}</em><button className="queue-clear" title="清空队列（唯一下队入口，同步清 WAL）" onClick={() => p.onQueueClear()}>清空</button></div>
      <div className="queue-list">{p.queue.map((qm, i) => <div className="queue-row" key={qm.id}>
        <i>{i + 1}</i>
        <span
          className={`queue-txt${qx[qm.id] ? " open" : ""}`}
          title={qm.text}
          onClick={() => setQx((m) => ({ ...m, [qm.id]: !m[qm.id] }))}
        >{qm.text}</span>
        <div className="queue-ops">
          <button className="steer-btn" title="立即：中断当前轮，先执行这条，其余队列保留续跑" onClick={() => p.onQueueRun(qm.id)}>⚡</button>
          <button className="steer-btn" title="插话：当前轮工具调用结束即送达，不等整轮完成" onClick={() => p.onSteer(qm.text, qm.id)}>⇥</button>
          <button title="移到最前" disabled={i === 0} onClick={() => p.onQueueMove(i, qm.id)}>↑</button>
          <button title="移除" aria-label={`移除排队消息 ${qm.id}`} onClick={() => p.onQueueRemove(qm.id)}>×</button>
        </div>
      </div>)}</div>
    </div>}
  </div>;
}
