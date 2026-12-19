// TicketList.tsx — 云效风列表视图 + 展开明细行 + 云效子项递归行（Task 4 自 App.tsx 拆出）
// 第二批任务4：行内只留「对话」+ 阶段主按钮，回修/回退/改 worktree/归档收进「…」溢出菜单（复用 Board.openTicketMenu）
// 第二批任务5：↑↓ 移动选中行（高亮+滚入视野）、Enter 进对话；输入框/弹层/按钮聚焦时不触发
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { groupTickets, prevStage, stageAction, STAGES, deployBadgeOf, type Stage, type Ticket, chatRoleFor } from "../model";;
import { STAGE_NAME } from "../lib";
import { StageTrack } from "./StageTrack";
import { Ico } from "./icons";
import { ContractWaiverButton } from "./ContractWaiverButton";
import { useApp } from "../state/AppContext";
import { useTicketStore } from "../stores/ticket";
import "./ticket-list.css";

// ponytail: 云效风列表视图——表头灰底、实心状态胶囊、按阶段分组页签；单行一条、固定操作列
export function TicketList({ tickets, busy, onChat, advance, pickerFor, showArtifacts, showDeploy, setAlias, setSprint, setRelated, patchPlan, yxDrift, openTicketMenu, claim, me = "" }: {
  tickets: Record<string, Ticket>; busy: string[];
  onChat: (id: string, chatRole?: string) => void; advance: (t: Ticket) => void;
  pickerFor: (t: Ticket) => void; showArtifacts: (t: Ticket) => void;
  showDeploy?: (t: Ticket) => void; // G-1 发布徽标点开详情（列表视图与看板共用同一套展示口径）
  setAlias: (t: Ticket) => void; setSprint: (t: Ticket) => void; setRelated: (t: Ticket) => void; patchPlan: (t: Ticket, fields: Partial<Ticket>) => void;
  yxDrift: (t: Ticket) => boolean;
  openTicketMenu: (t: Ticket, extra?: { value: string; label: string }[]) => void;
  claim?: (t: Ticket) => void; me?: string; // TEAM-DEPLOY A4：认领按钮 + 当前操作者（owner 徽标「我」标注）
}) {
  const { selected, onSelect, onError } = useApp();
  const loaded = useTicketStore((s) => s.loaded); // 任务1：首拉完成前不出「暂无工单」
  const loadError = useTicketStore((s) => s.loadError);
  const [stageFilter, setStageFilter] = useState<Stage | "">("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [yxSyncing, setYxSyncing] = useState(false); // ponytail: 行内云效状态回写中（TicketList 作用域——行内控件在这，不在 ExpandRow）
  const all = Object.values(tickets).filter((t) => !t.id.startsWith("sched:")).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const byStage = groupTickets(Object.fromEntries(all.map((t) => [t.id, t])));
  const rows = stageFilter ? byStage[stageFilter] : all;
  const hasFailLocal = (t: Ticket) => Object.values(t.artifacts ?? {}).some((v: any) => v?.verdict === "FAIL");
  // 第二批任务4：「…」菜单前置项（回修/回退/归档）；改 worktree/关联工单由 openTicketMenu 自带
  const menuExtra = (t: Ticket): { value: string; label: string }[] => [
    ...(hasFailLocal(t) && (t.fixAttempts ?? 0) < 2 ? [{ value: "fix", label: `⟳ 一键回修（带 FAIL 摘要回 developing）${(t.fixAttempts ?? 0) ? ` ${t.fixAttempts}/2` : ""}` }] : []),
    ...(prevStage(t.stage) ? [{ value: "back", label: `回退到「${STAGE_NAME[prevStage(t.stage)!]}」` }] : []),
    { value: "arch", label: "归档工单（历史保留，可在归档区恢复）" },
  ];
  // 第二批任务5：列表键盘导航——↑↓ 移动选中、Enter 进对话；输入框/textarea/select/button/弹层打开时不抢键
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Enter") return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.tagName === "BUTTON" || el.isContentEditable || el.getAttribute("role") === "button")) return;
      if (document.querySelector(".modal-overlay")) return; // 弹层（uiPick/uiConfirm 等）开着时不抢
      const ids = rows.map((t) => t.id);
      if (!ids.length) return;
      const cur = ids.indexOf(selected);
      if (e.key === "Enter") {
        const hit = cur >= 0 ? rows[cur] : undefined;
        if (hit) onChat(hit.id, chatRoleFor(hit)); // 与行内「对话」按钮同行为
        return;
      }
      e.preventDefault(); // 拦页面滚动，↑↓ 只动选中行
      const next = cur < 0 ? 0 : e.key === "ArrowDown" ? Math.min(cur + 1, ids.length - 1) : Math.max(cur - 1, 0);
      if (ids[next] === selected) return;
      onSelect(ids[next]);
      requestAnimationFrame(() => (document.querySelector(".tl-row.selected") as HTMLElement | null)?.scrollIntoView({ block: "nearest" }));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [rows, selected, onSelect, onChat]);
  return <div className="ticket-list">
    <div className="tl-groupbar">
      <em>按阶段：</em>
      <button className={stageFilter === "" ? "grp on" : "grp"} onClick={() => setStageFilter("")}>全部<sup>{all.length}</sup></button>
      {STAGES.map((st) => byStage[st].length > 0 && <button key={st} className={stageFilter === st ? "grp on" : "grp"} onClick={() => setStageFilter(stageFilter === st ? "" : st)}>{STAGE_NAME[st]}<sup>{byStage[st].length}</sup></button>)}
    </div>
    <div className="tl-table">
      {/* P0 网格对齐：表头 9 列与行 9 格一一对齐（此前表头 8 span / 行 7 格 / 9 轨道，日期挤在一格互相遮挡） */}
      <div className="tl-head"><span aria-hidden="true"/><span>工单</span><span>状态 / 云效</span><span>负责人</span><span>计划开始</span><span>计划完成</span><span>worktree / 分支</span><span>更新时间</span><span className="tl-ops">操作</span></div>
      {rows.map((t) => {
        const action = stageAction(t.stage, (t as any).kind); const isBusy = busy.includes(t.id);
        const arts = Object.entries(t.artifacts ?? {});
        return <div className="tl-rowwrap" key={t.id}>
          <div className={selected === t.id ? "tl-row selected" : "tl-row"} onClick={() => onSelect(t.id)}>
          <span className="tl-exp" role="button" title="展开/收起" aria-expanded={expanded.has(t.id)} onClick={(e) => { e.stopPropagation(); setExpanded((s) => { const n = new Set(s); n.has(t.id) ? n.delete(t.id) : n.add(t.id); return n; }); }}><Ico name="chev" className={expanded.has(t.id) ? "open" : ""}/></span>
          <span className="tl-id" title={`${t.id}${t.alias ? ` · ${t.alias}` : ""}${t.sprint ? ` · 迭代 ${t.sprint}` : ""}`}>
            <span className="tl-name">
              {t.pendingGate && !isBusy && <span className="gate-badge" title="人工闸门待确认">⏎ 待确认</span>}
              {t.contractStale && <span className="contract-stale-badge" title="FE-BE P3：后端契约在本票开发期间有更新——重读最新契约核对后回炉 developing 即清除">⚠️ 契约已更新</span>}
              {t.owner
                ? <span className="owner-badge" role={claim && t.owner !== me ? "button" : undefined} title={t.owner === me ? "我认领的工单" : `owner：${t.owner}${claim ? "（点按接管转让）" : ""}`} onClick={(e) => { if (claim && t.owner !== me) { e.stopPropagation(); claim(t); } }}>{t.owner === me ? "👤 我" : `👤 ${t.owner}`}</span>
                : claim && <button className="claim-btn" title="认领这张工单（认领后事件流/审计留痕）" onClick={(e) => { e.stopPropagation(); claim(t); }}>认领</button>}
              {yxDrift(t) && <span className="gate-badge yx-drift" title={`云效 ${t.yxStatus} 与本地 ${STAGE_NAME[t.stage]} 不一致`}>◌ 云效</span>}
              <span className="tl-title">{t.alias ?? t.id}</span>
              {(() => { const lb = Object.values(tickets).filter((x) => x.related?.includes(t.id)).map((x) => x.id); return lb.length ? <span className="gate-badge" title={`被关联：${lb.join("、")}`}>⛓ {lb.length}</span> : ""; })()}
            </span>
            {t.sprint && <em className="tl-sub">迭代 {t.sprint}</em>}
          </span>
          <span className="tl-stage">
            <span className="tl-stage-line">
              <span className={`tl-status ${t.stage}`}>{STAGE_NAME[t.stage]}</span>
              {isBusy && <em className="tl-busy">执行中</em>}
              {arts.map(([st, v]: [string, any]) => <button key={st} className={`verdict-badge ${v.verdict === "PASS" ? "pass" : v.verdict === "FAIL" ? "fail" : "doc"}`} title={`${STAGE_NAME[st as Stage] ?? st} 产物`} onClick={(e) => { e.stopPropagation(); showArtifacts(t); }}>{v.verdict === "PASS" ? "✓ PASS" : v.verdict === "FAIL" ? "✕ FAIL" : v.verdict ?? "产物"}</button>)}
              {t.deploy && (() => { const db = deployBadgeOf(t.deploy!); return <button className={`verdict-badge ${db.cls}`} title={`${db.title}${showDeploy ? "（点击查看发布事件）" : ""}`} onClick={(e) => { e.stopPropagation(); showDeploy?.(t); }}>{db.label}</button>; })()}
            </span>
            {/* ponytail: 云效状态行内直改（选择即回写）；P0 起独占状态列第二行，不再和日期挤一格 */}
            <select className={`plan-select${t.yxStatus === "已完成" ? " st-done" : t.yxStatus === "进行中" ? " st-doing" : t.yxStatus === "已阻塞" ? " st-block" : ""}`} defaultValue={t.yxStatus ?? ""} aria-label="云效状态" onChange={(e) => { const v = e.target.value; patchPlan(t, { yxStatus: v }); if (v && /^HLKCRM-\d+$/.test(t.id)) { setYxSyncing(true); api<{ ok: boolean; message: string }>("/meta/yxsync", { id: t.id, yxStatus: v }).then((r) => { if (!r.ok && r.message) onError(`云效回写失败：${r.message}`, "warn"); }).catch((e2: any) => onError(`云效回写失败：${e2.message}`, "warn")).finally(() => setYxSyncing(false)); } }} disabled={yxSyncing}><option value="">--</option><option>未开始</option><option>进行中</option><option>已完成</option><option>已阻塞</option></select>
            {yxSyncing && <span className="tl-busy">回写中…</span>}
          </span>
          <span className="tl-assignee" title={t.yxAssignee ?? ""}>{t.yxAssignee ?? "--"}</span>
          <PlanDate value={t.planStart ?? ""} label="计划开始" onPick={(v) => patchPlan(t, { planStart: v })} onClear={() => patchPlan(t, { planStart: "" })}/>
          <PlanDate value={t.planEnd ?? ""} label="计划完成" onPick={(v) => patchPlan(t, { planEnd: v })} onClear={() => patchPlan(t, { planEnd: "" })}/>
          <span className="tl-wt" title={t.worktree ?? ""}>{t.worktree ? t.worktree.split("/").pop() : "--"}</span>
          <span className="tl-time">{t.updatedAt ? new Date(t.updatedAt).toLocaleDateString() : "--"}</span>
          <span className="tl-ops" onClick={(e) => e.stopPropagation()}>
            {/* 第二批任务4：每行可见按钮 ≤ 2 + 1 个「…」——低频操作（回修/回退/改 worktree/归档/关联）收进溢出菜单 */}
            <button onClick={() => onChat(t.id, chatRoleFor(t))}>对话</button>
            {action && <button className="accent" disabled={isBusy} title={action.confirm ? `人工闸门 → ${STAGE_NAME[action.to]}` : undefined} onClick={() => advance(t)}>{isBusy ? "执行中" : action.label}</button>}
            {/* P3.1 契约硬闸逃生口：done + 最近审查 FAIL + 契约机器闸字样 → 安静行内按钮（仅命中时出现） */}
            <ContractWaiverButton t={t}/>
            <button className="ws-add tl-more" title="更多操作（回修 / 回退 / 改 worktree / 归档 / 关联工单）" aria-label="更多操作" onClick={() => openTicketMenu(t, menuExtra(t))}><Ico name="more"/></button>
          </span>
          </div>
          {expanded.has(t.id) && <ExpandRow key={`${t.id}:d`} t={t} tickets={tickets} setAlias={setAlias} setSprint={setSprint} setRelated={setRelated} pickerFor={pickerFor} patchPlan={patchPlan}/>}
        </div>;
      })}
      {loadError ? <div className="empty load-failed ticket-empty" role="alert">加载失败：{loadError}（点右上 ⟳ 或按 R 重试）</div>
        : !loaded ? <div className="empty tl-loading ticket-empty">⟳ 加载中…</div>
        : !rows.length && <div className="empty ticket-empty">暂无工单</div>}
      {!loaded && !loadError && <div className="tl-skel" aria-hidden="true">{[0, 1, 2].map((i) => <div className="sk-row" key={i}/>)}</div>}
    </div>
  </div>;
}

// 任务5：工单行日期减噪——空值只显示「--」，点击弹原生 picker（选完即收，不常驻空 date 控件、不误触写库）；已设值显示日期并可一键清除
function PlanDate({ value, label, onPick, onClear }: { value: string; label: string; onPick: (v: string) => void; onClear: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const closeFallback = () => ref.current?.classList.remove("show-fallback");
  const open = () => {
    const el = ref.current;
    if (!el) return;
    try { el.showPicker(); } // Chromium/Electron：程序化拉起原生日期选择器，选完即收
    catch { el.classList.add("show-fallback"); el.focus(); } // 受限环境兑底：临时露出原生输入框手动选
  };
  return <span className={`plan-date${value ? " set" : ""}`}>
    <span className="plan-date-val" role="button" tabIndex={0} title={value ? `${label}：${value}（点击修改 · 点 × 清除）` : `${label}：点击设置`} onClick={open} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } }}>{value || "--"}</span>
    {value && <span className="plan-date-x" role="button" tabIndex={0} aria-label={`清除${label}`} title={`清除${label}`} onClick={(e) => { e.stopPropagation(); closeFallback(); onClear(); }} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); closeFallback(); onClear(); } }}>×</span>}
    <input ref={ref} type="date" className="plan-date-native" value={value ?? ""} aria-label={label} tabIndex={-1}
      onChange={(e) => { const v = e.target.value; if (v) { onPick(v); closeFallback(); } }} // 清空不落库（清除走专用 ×）
      onBlur={closeFallback}/>
  </span>;
}

// ponytail: 展开明细行——本地字段点按即改 + 云效子项懒加载（编号跳云效详情）
function ExpandRow({ t, tickets, setAlias, setSprint, setRelated, pickerFor, patchPlan }: {
  t: Ticket; tickets: Record<string, Ticket>;
  setAlias: (t: Ticket) => void; setSprint: (t: Ticket) => void; setRelated: (t: Ticket) => void;
  pickerFor: (t: Ticket) => void; patchPlan: (t: Ticket, fields: Partial<Ticket>) => void;
}) {
  const { onError } = useApp();
  const [kids, setKids] = useState<{ serial: string; subject: string; status: string; assignee: string; url: string }[] | null>(null);
  const [searchUrl, setSearchUrl] = useState(""); // 「在云效中打开」的地址由后端按工单所属空间给出；拿不到就不显示，不在前端猜空间
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    // 只是「要不要发请求」的预判；工单号是否属于云效以内核为准（src/yunxiao-team.ts）
    if (!/^HLKCRM-\d+$/.test(t.id)) return;
    let alive = true;
    setLoading(true);
    api<{ items: { serial: string; subject: string; status: string; assignee: string; url: string }[]; searchUrl?: string }>(`/yunxiao/children?id=${encodeURIComponent(t.id)}`)
      .then((d) => { if (alive) { setKids(d.items ?? []); setSearchUrl(d.searchUrl ?? ""); } })
      .catch((e: any) => { if (alive) { setKids([]); onError(e.message); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [t.id]);
  return <div className="tl-detail" onClick={(e) => e.stopPropagation()}>
    <span className="tl-field tl-track-row"><StageTrack stage={t.stage}/></span>
    <span className="tl-field"><em>别名</em><code role="button" title="点击修改" onClick={() => setAlias(t)}>{t.alias ?? "--"}</code></span>
    <span className="tl-field"><em>迭代</em><code role="button" title="点击修改" onClick={() => setSprint(t)}>{t.sprint ?? "--"}</code></span>
    <span className="tl-field tl-rel"><em>关联工单</em>{t.related?.length ? t.related.map((rid) => <code key={rid} role="button" title="点击修改关联" onClick={() => setRelated(t)}>⇄ {rid}{tickets[rid] ? ` ${STAGE_NAME[tickets[rid].stage]}` : ""}</code>) : <code role="button" title="点击添加关联" onClick={() => setRelated(t)}>--</code>}</span>
    <span className="tl-field"><em>worktree</em><code role="button" title="点击修改" onClick={() => pickerFor(t)}>{t.worktree ?? "--"}</code></span>
    <div className="tl-kids">
      <div className="tl-kids-head"><em>云效子项</em>{loading && <span className="tl-busy">⟳ 查询中…</span>}{kids && !kids.length && <span className="tl-faint">无子项（或工单号未匹配到云效）</span>}{kids && kids.length > 0 && searchUrl && <button className="ws-add" onClick={() => window.open(searchUrl, "_blank")}>在云效中打开 ↗</button>}</div>
      {kids?.map((k) => <KidRow key={k.serial} k={k} depth={0}/>)}
    </div>
  </div>;
}

// ponytail: 子项递归行——有下级可展开再查（每层单独拉，5min 缓存在 kernel）；状态列行内下拉直改（回写云效）
function KidRow({ k, depth }: { k: { serial: string; subject: string; status: string; assignee: string; url: string }; depth: number }) {
  const [open, setOpen] = useState(false);
  const [grandkids, setGrandkids] = useState<{ serial: string; subject: string; status: string; assignee: string; url: string }[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState(k.status);
  const [saving, setSaving] = useState(false);
  const changeStatus = (v: string) => {
    if (!v || v === status) return;
    const old = status; setStatus(v); setSaving(true);
    api<{ ok: boolean; message: string }>("/meta/yxsync", { id: k.serial, yxStatus: v })
      .then((r) => { if (!r.ok) { setStatus(old); if (r.message) console.warn("云效回写失败:", r.message); } })
      .catch(() => setStatus(old))
      .finally(() => setSaving(false));
  };
  const toggle = () => {
    setOpen((o) => !o);
    if (!open && !grandkids && !loading) {
      setLoading(true);
      api<{ items: typeof grandkids }>(`/yunxiao/children?id=${encodeURIComponent(k.serial)}&drill=1`)
        .then((d) => setGrandkids(d.items ?? []))
        .catch(() => setGrandkids([]))
        .finally(() => setLoading(false));
    }
  };
  // 内联豁免：子项和空提示的左缩进均依赖递归深度，空提示另加 30px 对齐正文。
  return <>
    <div className={`tl-kid${depth > 0 ? " kid-nested" : ""}`} style={{ paddingLeft: depth * 16 }}>
      <button className={`kid-toggle${open ? " open" : ""}`} title={open ? "收起" : "查询子项"} onClick={toggle}>{loading ? "⟳" : "▸"}</button>
      <a className="tl-kid-id" href={k.url} target="_blank" rel="noreferrer" title="打开云效详情">{k.serial}</a>
      <span className="tl-kid-subject" title={k.subject}>{k.subject}</span>
      <span className="tl-kid-user" title={k.assignee}>{k.assignee}</span>
      {/* ponytail: 状态行内下拉直改——选择即回写云效（失败回滚显示） */}
      <select className={`tl-kid-status-edit ${status.includes("完成") ? "st-done" : status.includes("进行") || status.includes("开发") ? "st-doing" : "st-todo"}`} value={status} disabled={saving} onChange={(e) => changeStatus(e.target.value)}>
        <option value="未开始">未开始</option>
        <option value="处理中">处理中</option>
        <option value="已完成">已完成</option>
      </select>
    </div>
    {open && grandkids?.map((g) => <KidRow key={g.serial} k={g} depth={depth + 1}/>)}
    {open && grandkids && !grandkids.length && <div className="tl-faint kid-empty" style={{ paddingLeft: depth * 16 + 30 }}>无下级子项</div>}
  </>;
}
