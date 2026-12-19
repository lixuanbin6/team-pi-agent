// FocusView.tsx — 工作流焦点视图（PLAN-UI-UNIFY 二期批次A）：dir-2「左索引 + 右详情」骨架
// 左侧按七阶段分组的工单索引（6px 状态点 + 工单号 + 滞留时长），右侧选中工单的闸门卡/阶段轨道/产物。
// 只做呈现层重排：advance/showArtifacts/showDeploy/onChat 全部复用 Board 现有函数，业务逻辑零改动。
import { STAGES, type Stage, type Ticket, chatRoleFor } from "../model";
import { STAGE_NAME } from "../lib";
import { relativeAge } from "../lib";
import { StageTrack } from "./StageTrack";
import "./focus-view.css";

const KIND_LABEL: Record<string, string> = { requirement: "需求", bug: "缺陷", risk: "风险" };

function dotClass(t: Ticket, busy: string[]): string {
  if (busy.includes(t.id)) return "run";
  if (t.pendingGate) return "warn";
  if (Object.values(t.artifacts ?? {}).some((v: any) => v?.verdict === "FAIL")) return "err";
  if (t.stage === "deployed") return "ok";
  return "";
}

function GateCard({ t, busy, onChat, advance, showArtifacts, showDeploy }: {
  t: Ticket; busy: string[]; onChat: (id: string, role?: string) => void;
  advance: (t: Ticket) => void; showArtifacts: (t: Ticket) => void; showDeploy: (t: Ticket) => void;
}) {
  const isBusy = busy.includes(t.id);
  const waiting = t.pendingGate && !isBusy;
  const fails = Object.entries(t.artifacts ?? {}).filter(([, v]: [string, any]) => v?.verdict === "FAIL");
  return <div className="card gate-card">
    <div className="h"><b>{waiting ? `正在等：${STAGE_NAME[t.pendingGate!.stage]} 闸门确认` : isBusy ? "阶段执行中" : t.stage === "deployed" ? "已部署 · 全流程完成" : "无阻塞"}</b><span className="mono">{t.alias ?? t.id} · {KIND_LABEL[t.kind ?? "requirement"] ?? t.kind}</span></div>
    {waiting && <div className="chk wn"><div className="s">▲</div><div className="t">人工闸门待确认：{STAGE_NAME[t.pendingGate!.stage]}（自 {new Date(t.pendingGate!.requestedAt).toLocaleString()}）</div><div className="d">推进前需要人工确认——右侧「{STAGE_NAME[t.pendingGate!.stage]}」按钮即确认动作</div></div>}
    {isBusy && <div className="chk ok"><div className="s">●</div><div className="t">智能体正在执行当前阶段</div><div className="d">卡片按钮显示「执行中」；可点「对话」查看实时进度</div></div>}
    {t.contractStale && <div className="chk er"><div className="s">✕</div><div className="t">契约已更新：后端契约在本票开发期间有变更</div><div className="d">重读最新契约核对后回炉 developing 即清除</div></div>}
    {fails.map(([st]) => <div className="chk er" key={st}><div className="s">✕</div><div className="t">{STAGE_NAME[st as Stage] ?? st} 产物 FAIL</div><div className="d">点「回修」带 FAIL 摘要回 developing（最多 2 次），或「产物」看完整报告</div></div>)}
    {t.deploy && <div className="chk ok"><div className="s">●</div><div className="t">有发布记录</div><div className="d">点「发布」查看发布状态与事件时间线</div></div>}
    {!waiting && !isBusy && !t.contractStale && !fails.length && !t.deploy && <div className="chk ok"><div className="s">●</div><div className="t">当前阶段就绪</div><div className="d">推进到下一阶段：{STAGE_NAME[STAGES[Math.min(STAGES.indexOf(t.stage) + 1, STAGES.length - 1)]]}</div></div>}
    <div className="act">
      <button onClick={() => onChat(t.id, chatRoleFor(t))}>对话</button>
      <button className="pri" disabled={isBusy} onClick={() => advance(t)}>{isBusy ? "执行中…" : "推进 ⏎"}</button>
      <button onClick={() => showArtifacts(t)}>产物</button>
      <button onClick={() => showDeploy(t)}>发布</button>
    </div>
  </div>;
}

export function FocusView({ tickets, busy, selected, onSelect, onChat, advance, showArtifacts, showDeploy }: {
  tickets: Ticket[]; busy: string[]; selected?: string; onSelect: (id: string) => void;
  onChat: (id: string, role?: string) => void; advance: (t: Ticket) => void;
  showArtifacts: (t: Ticket) => void; showDeploy: (t: Ticket) => void;
}) {
  const groups: Record<Stage, Ticket[]> = Object.fromEntries(STAGES.map((s) => [s, []])) as any;
  for (const t of tickets) if (!t.archived && !t.id.startsWith("sched:")) groups[t.stage].push(t);
  const t = selected ? tickets.find((x) => x.id === selected) : undefined;
  return <div className="focus-board">
    <aside className="focus-idx">
      {STAGES.filter((s) => groups[s].length > 0).map((s) => <div key={s}>
        <div className="grp"><b>{STAGE_NAME[s].toUpperCase()}</b><span>· {groups[s].length}</span></div>
        {groups[s].map((tk) => <div key={tk.id} className={`row${selected === tk.id ? " on" : ""}`} onClick={() => onSelect(tk.id)}>
          <i className={dotClass(tk, busy) || undefined} data-dot={dotClass(tk, busy)} />
          <code>{tk.alias ?? tk.id}</code>
          <span className="kind">{KIND_LABEL[tk.kind ?? "requirement"] ?? tk.kind}{tk.pendingGate ? " · 待确认" : ""}</span>
          <span className="age" title={new Date(tk.updatedAt).toLocaleString()}>{relativeAge(tk.updatedAt)}</span>
        </div>)}
      </div>)}
      {!tickets.length && <div className="focus-empty">暂无工单——用上方「+ 新建工单」创建</div>}
    </aside>
    <div className="focus-detail">
      {!t ? <div className="focus-empty">← 从左侧选一张工单看详情</div> : <>
        <div className="sec-k"><span className="n">01</span><b>闸门卡 · {t.alias ?? t.id}</b><span className="ev">{STAGE_NAME[t.stage]}{t.sprint ? ` · ${t.sprint}` : ""}{t.owner ? ` · ${t.owner === selected ? "" : ` · ${t.owner}`}` : ""}</span></div>
        <GateCard t={t} busy={busy} onChat={onChat} advance={advance} showArtifacts={showArtifacts} showDeploy={showDeploy}/>
        <div className="sec-k"><span className="n">02</span><b>阶段轨道</b><span className="ev">{STAGES.indexOf(t.stage) + 1}/{STAGES.length}</span></div>
        <div className="card"><div className="steps"><StageTrack stage={t.stage}/></div></div>
        <div className="sec-k"><span className="n">03</span><b>产物与发布</b><span className="ev">{Object.keys(t.artifacts ?? {}).length} 份产物{t.deploy ? " · 已发布" : ""}</span></div>
        <div className="card">
          {Object.keys(t.artifacts ?? {}).length > 0 ? <div className="artifacts-row focus-arts">{Object.entries(t.artifacts ?? {}).map(([st, v]: [string, any]) => <button key={st} className={`verdict-badge ${v.verdict === "PASS" ? "pass" : v.verdict === "FAIL" ? "fail" : "doc"}`} title={`${STAGE_NAME[st as Stage] ?? st} 产物，点击查看全文`} onClick={() => showArtifacts(t)}>{v.verdict === "PASS" ? "✓ PASS" : v.verdict === "FAIL" ? "✕ FAIL" : `${v.verdict ?? "产物"} ${STAGE_NAME[st as Stage] ?? st}`}</button>)}</div> : <p className="focus-none">暂无阶段产物</p>}
          <div className="act"><button onClick={() => showArtifacts(t)}>查看产物全文</button>{t.deploy && <button onClick={() => showDeploy(t)}>发布详情</button>}</div>
        </div>
      </>}
    </div>
  </div>;
}
