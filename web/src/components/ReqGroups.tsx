// ReqGroups.tsx — FE-BE 需求聚合卡（PLAN-FE-BE-WORKFLOW §5D）：看板「需求组」视图
// 一需求 = 1 后端锚行 + N 前端成员行；WaPi DelegateCard 三表达——
//   ① 行级状态（执行中脉冲/已完成/已中断/等待 + StageTrack 色条 + 阶段名）
//   ② 聚合计数（done/running/error/total 徽章）
//   ③ 实时计时器（组头 mm:ss 每秒跳动）
// 数据源：/state related[]（主）+ GET /fanout?parent=锚（增强 busy/streaming/error，fanout 拆分组才有）。
// 点行跳对话（chatRoleFor 按阶段/类型分流角色）。
import { useEffect, useMemo, useState } from "react";
import { apiSafe } from "../lib";
import { chatRoleFor, type Ticket } from "../model";
import { StageTrack } from "./StageTrack";
import { Ico } from "./icons";
import { buildReqGroups, fmtElapsed, matchSide, sidesOf, type FanChildInfo, type ReqRow } from "./reqgroups-core";
import { STAGE_NAME } from "../lib";

const STATUS_LABEL: Record<string, string> = { running: "执行中", done: "已完成", error: "已中断", idle: "" };

export function ReqGroups({ tickets, busy, onChat }: {
  tickets: Ticket[];
  busy: string[];
  onChat: (id: string, chatRole?: string) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [fan, setFan] = useState<Record<string, FanChildInfo>>({}); // 子票 id → fanout 状态增强

  // 实时计时器：1s 心跳（重渲染走 fmtElapsed；prefers-reduced-motion 不影响文本更新）
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, []);

  const groups = useMemo(() => buildReqGroups(tickets, busy), [tickets, busy]);
  const [side, setSide] = useState(""); // 端筛选（批次 3 任务 3.2）："" = 全部端；候选=票表出现过的所属端（project）
  const sides = useMemo(() => sidesOf(tickets), [tickets]);

  // fanout 组增强：锚的子票（fanParent===锚）拉 /fanout?parent= 拿 started/error/busy（「已中断」数据源）
  const anchorIds = useMemo(() => groups.filter((g) => g.fanout).map((g) => g.anchorId).sort().join(","), [groups]);
  useEffect(() => {
    if (!anchorIds) { setFan({}); return; }
    let alive = true;
    const pull = () => {
      for (const id of anchorIds.split(",")) {
        apiSafe<{ children: { id: string; busy?: boolean; streaming?: boolean; started?: boolean; error?: string; verdict?: string }[] }>(`/fanout?parent=${encodeURIComponent(id)}`, undefined, { silent: true })
          .then((d) => {
            if (!alive || !d?.children) return;
            setFan((prev) => {
              const next = { ...prev };
              for (const c of d!.children) next[c.id] = { busy: c.busy, streaming: c.streaming, started: c.started, error: c.error, verdict: c.verdict };
              return next;
            });
          });
      }
    };
    pull();
    const iv = setInterval(pull, 10000); // 与看板 busy 轮询同节奏
    return () => { alive = false; clearInterval(iv); };
  }, [anchorIds]);

  if (!groups.length) return <div className="rg-empty">
    还没有需求组——在工单「更多操作 → 关联工单」里把后端票与前端票互相 <b>⇄ 关联</b>，
    或经 fanout 拆票（子票自动双向关联），这里会按组聚合成进度网格
  </div>;

  const merged = (r: ReqRow): ReqRow => {
    const f = fan[r.ticket.id];
    if (!f) return r;
    // fanout 状态增强优先（error/busy 比阶段推导更实时）
    if (f.error) return { ...r, status: "error", fanError: f.error };
    if (f.busy || f.streaming) return { ...r, status: "running" };
    return r;
  };

  return <div className="rg-wrap">
    {sides.length > 1 && <div className="rg-toolbar" style={{ marginBottom: 8 }}>
      <label style={{ fontSize: 12, color: "var(--text-3)" }}>端筛选：
        <select value={side} aria-label="按端过滤需求组" onChange={(e) => setSide(e.target.value)} style={{ marginLeft: 6 }}>
          <option value="">全部端</option>
          {sides.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
      </label>
    </div>}
    {groups.map((g) => {
      const rows = g.rows.map(merged).filter((r) => matchSide(r.ticket, side)); // 所属端=project、消费端=consumers 均可命中
      if (!rows.length) return null;
      const counts = {
        done: rows.filter((r) => r.status === "done").length,
        running: rows.filter((r) => r.status === "running").length,
        error: rows.filter((r) => r.status === "error").length,
        total: rows.length,
      };
      const running = counts.running > 0;
      return <article className="rg-card" key={g.anchorId}>
        <header className="rg-head">
          <span className="pcard-ic tone-accent" aria-hidden="true"><Ico name="board" size={14}/></span>
          <span className="rg-title">{g.anchorId}<small>{g.fanout ? "fanout 契约锚" : "需求组锚"}</small></span>
          <span className="rg-timer" title="组内最新一次活动距今（实时跳动）"><i style={{ background: running ? undefined : "var(--success)" }}/><b>{fmtElapsed(g.latest, now)}</b></span>
          <span className="rg-counts" role="status" aria-label="聚合计数">
            {counts.done > 0 && <span className="rg-count ok">✓ {counts.done}</span>}
            {counts.running > 0 && <span className="rg-count run">⟳ {counts.running}</span>}
            {counts.error > 0 && <span className="rg-count err">✕ {counts.error}</span>}
            <span className="rg-count">Σ {counts.total}</span>
          </span>
        </header>
        <div className="rg-rows">
          {rows.map((r) => <div
            key={r.ticket.id}
            className={`rg-row${r.anchor ? " anchor" : ""}`}
            role="button" tabIndex={0}
            title={`${r.ticket.alias ?? r.ticket.id} · ${STAGE_NAME[r.ticket.stage]}${r.fanError ? `（${r.fanError}）` : ""} —— 点击进入对话`}
            onClick={() => onChat(r.ticket.id, chatRoleFor(r.ticket))}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onChat(r.ticket.id, chatRoleFor(r.ticket)); } }}
          >
            <span className={`rg-dot ${r.status}`} aria-hidden="true"/>
            <span className="rg-name">{r.ticket.alias ?? r.ticket.id}{r.anchor && <em>锚 · 后端契约</em>}{!r.anchor && r.ticket.fanRole && <em>{r.ticket.fanRole}</em>}{r.ticket.project && <em> · {r.ticket.project}</em>}{!!r.ticket.consumers?.length && <em title="消费端：哪些端消费本票契约">→ {r.ticket.consumers.join("、")}</em>}</span>
            <span className="tl-track-row"><StageTrack stage={r.ticket.stage}/></span>
            <span className="rg-stage-name">{r.status === "running" ? <b style={{ color: "var(--warning)" }}>⟳ 执行中</b> : r.status === "error" ? <b style={{ color: "var(--danger)" }}>已中断</b> : r.status === "done" ? <b style={{ color: "var(--success)" }}>已完成</b> : STAGE_NAME[r.ticket.stage]}</span>
            <span className="rg-age">{new Date(r.ticket.updatedAt).toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
            <i className="chev" aria-hidden="true"/>
          </div>)}
        </div>
      </article>;
    })}
  </div>;
}
