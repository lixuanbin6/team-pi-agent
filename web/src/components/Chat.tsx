// Chat.tsx — 对话页：会话线管理/SSE 实时流/消息渲染/排队卡/ask 卡（Task 4 自 App.tsx 拆出）
import { useEffect, useMemo, useRef, useState } from "react";
import { api, base } from "../api";
import { uiConfirm, uiPrompt, uiPick } from "../ui";
import type { Conv, Provider, ModelGroup } from "../ui";
import type { Stage, Ticket } from "../model";
import { renderMd } from "../md";
import { PlanCard, parsePlanLines, type PlanStep } from "./PlanCard";
import { STAGE_NAME, relativeAge, stripMemoryBlock } from "../lib";
import { useApp } from "../state/AppContext";

// PLAN/STEP 行不进 live 正文：完整行剔除；末行可能是没写完的 **STE，也藏掉（message_end 后由计划卡接管）。
// 9800 实测 **STEP 1** 原文流进 live 正文——内核旧正则不吃 markdown 加粗，前端这里兜底剥行。
const PLAN_LINE = /^\s*(?:\*\*)?\s*(?:PLAN[:：]|STEP \d+\b)/i;
const stripPlanLive = (buf: string) => {
  const lines = buf.split("\n");
  return lines
    .filter((l, i) => (i < lines.length - 1 ? !PLAN_LINE.test(l) : !/^\s*(?:\*\*)?\s*(?:PLAN|STEP)/i.test(l)))
    .join("\n");
};

export function Chat({ ticket, aliasMap, initialRole = "" }: { ticket?: Ticket; aliasMap: Record<string, string>; initialRole?: string }) {
  const { project, tickets: stateTickets, roles, busyList, onSelectTicket, onRefresh, onError } = useApp();
  const [role, setRole] = useState(initialRole || "analyst");
  useEffect(() => { if (initialRole) setRole(initialRole); }, [initialRole]); // 看板跳转带角色
  const [message, setMessage] = useState(""); const [busy, setBusy] = useState(false);
  const draftKey = useRef("");
  const msgsRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const scrollToBottom = (smooth = true) => { msgsRef.current?.scrollTo({ top: msgsRef.current.scrollHeight, behavior: smooth ? "smooth" : "auto" }); };
  const saveDraft = () => { if (draftKey.current) localStorage.setItem(`pi:draft:${draftKey.current}`, message); };
  const loadDraft = (k: string) => { draftKey.current = k; setMessage(localStorage.getItem(`pi:draft:${k}`) ?? ""); };
  const [thinking, setThinking] = useState("high");
  const [thinkBuf, setThinkBuf] = useState("");
  const [modelRef, setModelRef] = useState("");
  const [activeModel, setActiveModel] = useState("");
  const [groups, setGroups] = useState<ModelGroup[]>([]);
  const [history, setHistory] = useState<{ who: string; text: string }[]>([]);
  const [convs, setConvs] = useState<Conv[]>([]);
  const [convsReady, setConvsReady] = useState(false);
  const [curSeq, setCurSeq] = useState(0);
  const [query, setQuery] = useState("");
  const activeKey = useRef("");
  const refreshConvs = () => api<Conv[]>("/conversations").then((d) => { setConvs(d); setConvsReady(true); }).catch((e: any) => onError(e.message));
  useEffect(() => { refreshConvs(); }, []);
  useEffect(() => { if (atBottom && history.length) scrollToBottom(false); }, [history.length]);
  // 历史计划卡折叠：事件委托（innerHTML 渲染没有自己的 onClick）；实时卡带 data-live 自管 open，跳过
  useEffect(() => {
    const root = msgsRef.current;
    if (!root) return;
    const onClk = (e: MouseEvent) => {
      const hit = (e.target as HTMLElement | null)?.closest?.(".plan-card .in-head, .plan-card .in-fold") as HTMLElement | null;
      if (!hit) return;
      const card = hit.closest(".plan-card") as HTMLElement | null;
      if (!card || card.hasAttribute("data-live")) return;
      const open = card.classList.toggle("open");
      const btn = card.querySelector(".in-head");
      if (btn) btn.setAttribute("aria-expanded", String(open));
    };
    root.addEventListener("click", onClk);
    return () => root.removeEventListener("click", onClk);
  }, []);
useEffect(() => { activeKey.current = ticket ? `${ticket.id}:${role}${curSeq > 1 ? `#${curSeq}` : ""}` : ""; }, [ticket?.id, role, curSeq]);
  useEffect(() => { if (ticket?.id) loadDraft(`${ticket.id}:${role}:auto`); }, [ticket?.id, role]);
  useEffect(() => {
    setHistory([]); setCurSeq(0); if (!ticket?.id) return;
    // 防串台：快速切换会话时，过期响应（旧会话的 /history）不得覆盖新会话的消息
    const reqKey = `${ticket.id}:${role}`;
    let cancelled = false;
    // 刷新后不丢生成中的内容：/history 附带 streaming 状态与已生成文本
    api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string; model?: string }; busy?: boolean }>(`/history?id=${encodeURIComponent(ticket.id)}&role=${role}`).then((d) => {
      if (cancelled) return;
      setHistory((() => {
              const msgs = d.msgs ?? [];
              const pu = pendingUserRef.current;
              if (!pu) return msgs;
              if (msgs.some((m) => m.who === "你" && m.text === pu.text)) { pendingUserRef.current = null; return msgs; }
              return [...msgs, { who: "你", text: pu.text } as any];
            })());
      if (d.streaming) { setBusy(true); setThinkBuf(stripPlanLive(stripMemoryBlock(d.streaming.text))); if (d.streaming.model) setActiveModel(d.streaming.model); }
      else setBusy(false);
    }).catch((e: any) => { if (!cancelled) onError(e.message); });
    return () => { cancelled = true; };
  }, [ticket?.id, role]);
  const openConv = (() => { let seqStamp = 0; return async (c: Conv) => { const my = ++seqStamp; saveDraft(); // 切线先清上一条的流式残留，防串显示
    setThinkBuf(""); setLiveText(""); setLiveTool(""); deltaBuf.current = ""; loadDraft(`${c.id}:${c.role}:${c.seq}`); try { await api("/conversations/select", { id: c.id, role: c.role, seq: c.seq }).catch((e: any) => { if (String(e.message).includes("会话不存在")) { refreshConvs(); throw new Error("该会话已删除，列表已刷新"); } throw e; }); localStorage.setItem(`pi:seen:${c.id}:${c.role}:${c.seq}`, c.updatedAt); onSelectTicket(c.id); setRole(c.role); const h = await api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string } }>(`/history?id=${encodeURIComponent(c.id)}&role=${c.role}&seq=${c.seq}`); if (my !== seqStamp) return; setHistory(h.msgs ?? []); setCurSeq(c.seq);
          if (h.streaming) { setBusy(true); setThinkBuf(stripPlanLive(stripMemoryBlock(h.streaming.text))); } } catch (e: any) { onError(e.message); } };}) ();
  // ponytail: 会话选中态持久化（id+role+seq），刷新后精确恢复到原对话线，不再乱跳
  const restoreKey = `pi:lastConv:${project}`;
  const jumpTarget = ticket?.id ? `${ticket.id}:${role}` : ""; // ponytail: 刚从看板跳转来的目标（id:role），挂载后列表里选中它
  useEffect(() => {
    if (!convsReady) return;
    const jump = jumpTarget ? convs.find((c) => `${c.id}:${c.role}` === jumpTarget) : undefined;
    const saved = localStorage.getItem(restoreKey);
    const mine = saved ? convs.find((c) => `${c.id}:${c.role}:${c.seq}` === saved) : undefined;
    const fallback = convs.filter((c) => !c.channel)[0];
    const target = jump ?? mine ?? fallback;
    if (target) openConv(target);
    else if (saved) localStorage.removeItem(restoreKey);
  }, [convsReady]); // ponytail: 只在会话列表首次加载完时恢复一次，后续切换由 openConv 自己写 localStorage
  useEffect(() => { if (ticket?.id && convsReady) localStorage.setItem(restoreKey, `${ticket.id}:${role}:${curSeq || 1}`); }, [ticket?.id, role, curSeq, convsReady]);
  useEffect(() => {
    if (!ticket && convs.length) { openConv(convs[0]); return; } // ponytail: 进对话页默认选中最新会话
    if (!ticket || busy) return;
    const mine = convs.filter((c) => c.id === ticket.id && c.role === role);
    if (!mine.length) return;
    const cur = mine.find((c) => c.seq === curSeq);
    // curSeq=0（刷新后未选线）或当前线 0 条且有内容的线存在 → 自动落到有数据的最新线
    // ponytail: 刚 /clear 的新空线不跳——localStorage 明确记录时尊重用户选择（否则 auto-jump 把刚清的屏又灌回旧消息）
    if (cur && !cur.count && localStorage.getItem("pi:lastConvClear") === `${ticket.id}:${role}`) return;
    if ((curSeq === 0 || (cur && cur.count === 0)) && mine.some((c) => c.count > 0)) {
      const best = mine.filter((c) => c.count > 0).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      openConv(best);
    }
  }, [convs, ticket?.id, role]);
  const deleteConv = async (c: Conv) => { if (!(await uiConfirm(`删除会话 ${c.id}${c.seq > 1 ? ` #${c.seq}` : ""}？（移入回收站，可在会话面板底部「回收站」恢复）`, { danger: true }))) return; try { const r = await fetch(base + "/conversations", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: c.id, role: c.role, seq: c.seq }) }); const d = await r.json(); if (!r.ok && r.status !== 404) throw new Error(d.error ?? "删除失败"); if (ticket?.id === c.id && role === c.role && curSeq === c.seq) { setHistory([]); setCurSeq(0); } await refreshConvs(); await refreshTrash(); } catch (e: any) { onError(e.message); } };
  // ponytail: 按组删除——组内每条线循环走同一 DELETE（回收站可整体恢复）
  const deleteConvGroup = async (label: string, items: Conv[]) => { if (!(await uiConfirm(`删除分组「${label}」下全部 ${items.length} 个会话？（移入回收站，可恢复）`, { danger: true }))) return; let ok = 0; for (const c of items) { try { const r = await fetch(base + "/conversations", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: c.id, role: c.role, seq: c.seq }) }); if (r.ok || r.status === 404) ok++; } catch {} } if (ticket && items.some((c) => c.id === ticket.id && c.role === role)) { setHistory([]); setCurSeq(0); } await refreshConvs(); await refreshTrash(); onError(`已删除 ${ok}/${items.length} 条`, "info"); };
  const [trash, setTrash] = useState<{ file: string; id: string; role: string; seq: number }[]>([]);
  const refreshTrash = () => api<{ file: string; id: string; role: string; seq: number }[]>("/trash").then(setTrash).catch((e: any) => onError(e.message));
  useEffect(() => { refreshTrash(); }, []);
  const purgeConv = async (f: string) => { if (!(await uiConfirm("从回收站彻底删除？（不可恢复）", { danger: true }))) return; try { await fetch(base + "/trash", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ file: f }) }); await refreshTrash(); } catch (e: any) { onError(e.message); } };
  const restoreConv = async (f: string) => { try { const r = await api<{ id: string; role: string; seq: number }>("/trash/restore", { file: f }); await refreshConvs(); await refreshTrash(); await openConv({ id: r.id, role: r.role, seq: r.seq, count: 0, updatedAt: "", preview: "" }); } catch (e: any) { onError(e.message); } };
  // ponytail: 新对话弹分组选择（全局 / 本项目工单），一组一次点击；绑工单顺手 /pin
  const newConversation = async () => {
    const opts = [
      { value: "__global__", label: "全局对话（不关联工单）" },
      ...Object.values(stateTickets).filter((t) => !t.id.startsWith("sched:") && !t.archived && t.id !== "__global__" && (t.project ?? project) === project).map((t) => ({ value: t.id, label: `${t.alias ?? t.id} · ${STAGE_NAME[t.stage]}` })),
    ];
    const v = await uiPick("新对话关联到哪个分组？", opts);
    if (v === null) return;
    const roleId = await uiPick("用哪个角色？", Object.entries(roles).map(([k, r]) => ({ value: k, label: r.displayName })));
    if (roleId === null) return;
    if (v !== "__global__") { try { await api("/pin", { id: v, project }); await onRefresh(); } catch (e: any) { return onError(e.message); } }
    try { const r = await api<{ seq: number }>("/conversations/new", { id: v, role: roleId }); setHistory([]); setThinkBuf(""); setLiveText(""); setLiveTool(""); setCurSeq(r.seq); refreshConvs(); onSelectTicket(v); setRole(roleId); } catch (e: any) { onError(e.message); }
  };
  const renameConversation = async (c: Conv) => { const title = await uiPrompt("会话标题", c.title ?? `${c.id}${c.seq > 1 ? ` #${c.seq}` : ""}`); if (!title?.trim()) return; try { await api("/conversations/rename", { id: c.id, role: c.role, seq: c.seq, title }); refreshConvs(); } catch (e: any) { onError(e.message); } };
  const stop = async () => { if (!ticket) return; try { await api("/stop", { id: ticket.id, role, seq: curSeq || undefined }); setBusy(false); } catch (e: any) { onError(e.message); } };
  // ponytail: 置顶为 UI 偏好，存 localStorage（key=pi:pinned），无 kernel 端点
  const pinnedKey = (c: Conv) => `pi:pinned:${c.id}:${c.role}:${c.seq}`;
  const isPinned = (c: Conv) => localStorage.getItem(pinnedKey(c)) === "1";
  const togglePin = (c: Conv) => { const k = pinnedKey(c); localStorage.setItem(k, localStorage.getItem(k) === "1" ? "0" : "1"); refreshConvs(); };
  // ponytail: 归档工单的对话从列表隐藏（票还在 state，历史不动；恢复归档即回来）——"工单删除/归档对话还在"根因
  const shownConvs = convs.filter((c) => {
    const t = stateTickets[c.id];
    if (t?.archived) return false;
    const q = query.trim().toLowerCase();
    const matchQ = `${c.title ?? ""} ${c.id} ${c.role} ${c.preview}`.toLowerCase().includes(q);
    return q ? matchQ : c.project === project; // ponytail: 有关键词跨项目搜，无关键词本项目
  });
  // 项目由页面右上角工作区选择器切换；列表内只按工单归并会话
  const convGroups = useMemo(() => {
    const g = new Map<string, { label: string; items: Conv[] }>();
    // ponytail: 频道会话（channel 有值）独立分组（「⇄ 频道名」），与工单/全局对话隔离降噪
    for (const c of shownConvs.filter((x) => x.channel)) {
      const label = `⇄ ${c.channel}`;
      if (!g.has(label)) g.set(label, { label, items: [] });
      g.get(label)!.items.push(c);
    }
    for (const c of shownConvs.filter((x) => !x.channel)) {
      const label = c.id === "__global__" ? (aliasMap[c.id] ?? "全局对话") : (aliasMap[c.id] ?? c.id);
      if (!g.has(c.id)) g.set(c.id, { label, items: [] });
      g.get(c.id)!.items.push(c);
    }
    return [...g.entries()].map(([id, v]) => ({ id, label: v.label, items: v.items.sort((a, b) => {
      const pa = localStorage.getItem(`pi:pinned:${a.id}:${a.role}:${a.seq}`) === "1";
      const pb = localStorage.getItem(`pi:pinned:${b.id}:${b.role}:${b.seq}`) === "1";
      return (Number(pb) - Number(pa)) || b.updatedAt.localeCompare(a.updatedAt);
    }) })).sort((a, b) => {
      const latest = (x: typeof a) => Math.max(...x.items.map((c) => Date.parse(c.updatedAt) || 0));
      return latest(b) - latest(a);
    });
  }, [shownConvs, aliasMap]);
  const [liveTool, setLiveTool] = useState("");
  // ask_user：agent 弹给用户的问题（右下角卡片，选项/自定义输入，答案 POST /ask）
  const pendingUserRef = useRef<{ text: string } | null>(null); // ponytail: 乐观用户消息（queued 期间 kernel 历史未写，轮询时保留）
  const [turnElapsed, setTurnElapsed] = useState(0);
  const [busyMap, setBusyMap] = useState<Record<string, boolean>>({}); // ponytail: per-key 生成状态，切会话不丢
  const turnStartRef = useRef(Date.now());
  useEffect(() => { if (busy) turnStartRef.current = Date.now(); }, [busy, ticket?.id, role]);
  // v7-O1 本轮过程（done 后从事件台账回放，不做 ToolCallCard）
  const [processLog, setProcessLog] = useState<{ type: string; text: string; ts: number }[]>([]);
  useEffect(() => { if (busy) setProcessLog([]); }, [busy]);
  const [ask, setAsk] = useState<{ id: string; question: string; options: string[]; detail?: string; expiresAt?: number; expired?: boolean } | null>(null);
  const [askText, setAskText] = useState("");
  const [, setAskTick] = useState(0); // C2: 倒计时每秒重绘
  useEffect(() => { if (!ask || ask.expired || !ask.expiresAt) return; const iv = setInterval(() => setAskTick((n) => n + 1), 1000); return () => clearInterval(iv); }, [ask?.id, ask?.expired, ask?.expiresAt]);
  const [liveText, setLiveText] = useState("");
  const deltaBuf = useRef("");
  // 计划卡：SSE plan 事件（PLAN:/STEP 行）→ 本回合执行进度卡；done 时随 live 区一起清
  const [plan, setPlan] = useState<{ title: string; steps: PlanStep[] } | null>(null);
  const [queue, setQueue] = useState<{ id: string; text: string }[]>([]);
  const handleImgFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]; if (!f) return;
    const rd = new FileReader();
    rd.onload = () => setImgPreview(String(rd.result));
    rd.readAsDataURL(f); e.target.value = "";
  };
  const [imgPreview, setImgPreview] = useState<string>("");
  const [stageArts, setStageArts] = useState<{ stage: string; verdict?: string; reply?: string; at: string }[]>([]);
  const [artExpanded, setArtExpanded] = useState<Record<string, boolean>>({}); // C7: 产物展开全文
  useEffect(() => {
    if (!ticket?.id) { setStageArts([]); return; }
    api<Record<string, { verdict?: string; reply?: string; at: string }>>(`/artifacts?id=${encodeURIComponent(ticket.id)}`).then((d) => {
      setStageArts(Object.entries(d).filter(([, a]) => a.reply).map(([stage, a]) => ({ stage, verdict: a.verdict, reply: a.reply, at: a.at })).sort((a, b) => b.at.localeCompare(a.at)));
    }).catch(() => setStageArts([]));
  }, [ticket?.id, ticket?.stage]);
  const [ctxUsage, setCtxUsage] = useState<{ tokens: number | null; contextWindow: number; percent: number | null } | null>(null);
  const [esEpoch, setEsEpoch] = useState(0);
  const [sseDown, setSseDown] = useState(false); // C8: 断线横幅
  // ponytail: 统一轮询——busy 3s 拉 history+queue+ctx，idle 10s 只拉 history（替代原来 3 个独立定时器）
  useEffect(() => {
    if (!ticket?.id) { setQueue([]); return; }
    const tick = async () => {
      const base0 = `id=${encodeURIComponent(ticket.id)}&role=${role}${curSeq > 1 ? `&seq=${curSeq}` : ""}`;
      api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string; model?: string } }>(`/history?${base0}`).then((d) => {
        setHistory((() => {
                const msgs = d.msgs ?? [];
                const pu = pendingUserRef.current;
                if (!pu) return msgs;
                if (msgs.some((m) => m.who === "你" && m.text === pu.text)) { pendingUserRef.current = null; return msgs; }
                return [...msgs, { who: "你", text: pu.text } as any];
              })());
        if (d.streaming) { setBusy(true); setThinkBuf(stripPlanLive(stripMemoryBlock(d.streaming.text))); if (d.streaming.model) setActiveModel(d.streaming.model); }
        else if (!sendingRef.current) setBusy(false); // ponytail: 本端刚发消息时不让轮询打灭打点（kernel memSearch/首包前 streaming 尚未置位）
      }).catch(() => {}); // C3: 轮询静默——断连由 C8 横幅提示
      if (busy) {
        api<{ id: string; text: string }[]>(`/queue?${base0}`).then(setQueue).catch(() => {}); // C3: 轮询静默
        api<{ tokens: number | null; contextWindow: number; percent: number | null }>(`/context?${base0}`).then((u) => setCtxUsage((prev) => (u.tokens === 0 && prev?.tokens ? { ...u, tokens: prev.tokens } : u))).catch(() => {}); // C3: 轮询静默
      } else setQueue([]);
    };
    tick();
    const iv = setInterval(tick, busy ? 3000 : 10000);
    return () => clearInterval(iv);
  }, [ticket?.id, role, busy, curSeq]);
  useEffect(() => {
    const es = new EventSource(base + "/events");
    es.onmessage = (ev) => { setSseDown(false); try { const d = JSON.parse(ev.data); if (d.key) { if (["model", "tool", "thinking", "delta", "retry"].includes(d.type)) setBusyMap((m) => ({ ...m, [d.key]: true })); if (d.type === "done" || d.type === "error") setBusyMap((m) => ({ ...m, [d.key]: false })); } const mine = activeKey.current; if (d.key && mine && d.key !== mine && !(d.key === mine.split("#")[0] && !mine.includes("#"))) return; if (["model", "tool", "thinking", "delta", "retry"].includes(d.type)) setBusy(true); if (d.type === "model") setActiveModel(`${d.provider}/${d.model}${d.thinking ? ` · ${d.thinking}` : ""}`); if (d.type === "tool") setLiveTool(`${d.name} ${String(JSON.stringify(d.args ?? {})).slice(0, 90)}`); if (d.type === "thinking") { setThinkBuf((b) => stripMemoryBlock(b + d.text).slice(-600)); setLiveText(""); } if (d.type === "delta") { deltaBuf.current += d.text; setLiveText(stripPlanLive(stripMemoryBlock(deltaBuf.current.slice(-2000)))); } if (d.type === "retry") { setLiveTool(`重试 ${d.attempt}/${d.maxAttempts} · ${Math.round((d.delayMs ?? 0) / 1000)}s · ${String(d.message).slice(0, 60)}`); } if (d.type === "plan") { setPlan(parsePlanLines(d.lines as string[])); } if (d.type === "queue") { setBusy(true); setLiveTool(`⏳ 模型并发已满，排队中（第 ${d.position} 位）——前序任务完成后自动开始`); } if (d.type === "yunxiao-draft") window.dispatchEvent(new Event("pi:yunxiao")); if (d.type === "ask") { if (d.event === "new") setAsk({ id: d.id, question: d.question, options: d.options ?? [], detail: d.detail, expiresAt: d.expiresAt, expired: false }); else setAsk((a) => (a && a.id === d.id ? { ...a, expired: true } : a)); } if (d.type === "error") onError(d.message); if (d.type === "done") { setBusy(false); setLiveTool(""); setThinkBuf(""); setLiveText(""); deltaBuf.current = ""; setTimeout(() => setPlan(null), 12000); // ponytail: plan/done 同毫秒到达会批处理成只显示 null——延迟 12s 保留完成态摘要，再交给历史卡（同构，交接不可见）
        const [aid, arole] = (d.key ?? activeKey.current ?? "").split(":");
        api<any[]>(`/activity?ticket=${encodeURIComponent(aid || "")}&role=${arole || ""}&since=${turnStartRef.current}&limit=80`).then((rows) => setProcessLog((rows ?? []).filter((r: any) => ["tool", "model", "error", "retry", "plan", "yunxiao-sync"].includes(r.type)).map((r: any) => ({ type: r.type, ts: r.ts, text: r.type === "tool" ? `${r.name} ${String(JSON.stringify(r.args ?? {})).slice(0, 100)}` : r.type === "error" ? String(r.message ?? "") : r.type === "yunxiao-sync" ? `${r.status ?? ""} ${r.ok ? "OK" : r.message ?? ""}` : r.model ? `${r.provider ?? ""}/${r.model}` : "" })))).catch(() => {});
                const [hid, hrest] = activeKey.current.split(":"); const [hrole, hseq] = hrest.split("#"); api<{ msgs: { who: string; text: string }[] }>(`/history?id=${encodeURIComponent(hid)}&role=${hrole}${hseq ? `&seq=${hseq}` : ""}`).then((r) => setHistory(r.msgs ?? [])).catch((e: any) => onError(e.message)); } } catch {} }; // C2: ask 事件——超时灰化不静默（new/expired）
    es.onerror = () => { setSseDown(true); es.close(); setTimeout(() => setEsEpoch((n) => n + 1), 3000); }; // ponytail: 3s 定时重连；C8 断线期间挂横幅
    return () => es.close();
  }, [esEpoch]);
  useEffect(() => {
    const pull = () => api<ModelGroup[]>("/models").then(setGroups).catch((e: any) => onError(e.message));
    pull();
    window.addEventListener("pi:refresh", pull);
    return () => window.removeEventListener("pi:refresh", pull);
  }, []);
  useEffect(() => {
    if (!groups.length) return;
    // 优先级：用户手选（localStorage）> 全局默认（settings.json）> 角色模型——刷新/切会话不丢手动选择
    const userPick = localStorage.getItem("pi:model");
    api<{ defaultProvider: string; defaultModel: string; defaultThinkingLevel?: string }>("/settings").then((s) => {
      const [wantedId, wantedLevel = "high"] = userPick
        ? [userPick.split("/")[1] ?? userPick, "high"]
        : s.defaultModel ? [s.defaultModel, s.defaultThinkingLevel || "high"] : (roles[role]?.model ?? "glm-5.2:high").split(":");
      const provHint = userPick ? userPick.split("/")[0] : s.defaultProvider;
      const all = groups.flatMap((g) => g.models.map((m) => ({ ...m, provider: g.provider })));
      const hit = all.find((m) => m.id === wantedId && (!provHint || m.provider === provHint))
        ?? all.find((m) => `${m.provider}/${m.id}` === `${provHint}/${wantedId}`)
        ?? { ...all[0], provider: groups[0].provider };
      setModelRef(`${hit.provider}/${hit.id}`);
      setThinking(hit.levels.includes(wantedLevel) ? wantedLevel : hit.levels.includes("high") ? "high" : hit.levels[hit.levels.length - 1]);
    }).catch((e: any) => onError(e.message));
  }, [groups, role, roles]);
  const curModel = groups.flatMap((g) => g.models.map((m) => ({ ...m, provider: g.provider }))).find((m) => `${m.provider}/${m.id}` === modelRef);
  const sendingRef = useRef(false); // ponytail: 发送窗口内轮询不得打灭 busy 打点（SSE busy 帧到达前 kernel streaming 尚未置位）
  const send = async () => {
    if (!ticket || (!message.trim() && !imgPreview)) return;
    const q = message; let queued = false;
    setMessage(""); setImgPreview(""); if (draftKey.current) localStorage.removeItem(`pi:draft:${draftKey.current}`); setBusy(true);
    // ponytail: /clear 特殊路径——kernel 换线+旧行挪 archive；UI 切 seq 清屏
    if (q.trim() === "/clear" || q.trim() === "/clear --history") {
      try {
        const r = await api<{ cleared: boolean; seq: number }>("/prompt", { id: ticket.id, role, message: q, seq: curSeq || undefined });
        if (r.cleared) { setHistory([]); setCurSeq(r.seq); setThinkBuf(""); localStorage.setItem("pi:lastConvClear", `${ticket.id}:${role}`); }
      } catch (e: any) { onError(e.message); }
      setBusy(false); refreshConvs();
      return;
    }
    // 乐观显示用户消息；queued 时 kernel 不写 history → 等 drain 发送后 5s 轮询 /history 自动出现
    setHistory((h) => [...h, { who: "你", text: q, image: imgPreview || undefined }]);
    try {
      sendingRef.current = true;
      const r = await api<{ reply: string; queued?: boolean }>("/prompt", { id: ticket.id, role, message: q, thinking, model: modelRef || undefined, image: imgPreview || undefined, seq: curSeq || undefined });
      queued = Boolean(r.queued);
    } catch (e: any) { onError(e.message); setBusy(false); }
    finally { sendingRef.current = false;
      // async 模式：busy 保持 true（打点动画即"思考中"），由 SSE done 或轮询 streaming 结束清除
      refreshConvs();
    }
  };
  const cfg = roles[role];
  const renameWorktree = async () => {
    if (!ticket) return;
    const repoPath = `~/.pi/workspaces/projects/${ticket.project ?? project}/repo`;
    const candidates = [...new Set([repoPath, ...Object.values(stateTickets).filter((t) => t.worktree && (t.project ?? project) === (ticket.project ?? project)).map((t) => t.worktree!), ticket.worktree ?? ""].filter(Boolean))];
    const custom = await uiPick("设置工作区（worktree）", [...candidates.map((c) => ({ value: c, label: c })), { value: "__custom__", label: "手动输入路径…" }]);
    if (custom === null) return;
    let w = custom;
    if (custom === "__custom__") { const v = await uiPrompt("worktree 路径", ticket.worktree ?? ""); if (!v?.trim()) return; w = v.trim(); }
    try { await api("/pin", { id: ticket.id, worktree: w, project: ticket.project }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  return <section className="page chat-layout"><aside className="conv-panel" style={{width:"var(--conv-w,300px)"}}><div className="conv-head"><button className="primary" onClick={() => newConversation()}>+ 新对话</button><input aria-label="搜索会话" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索会话…"/></div><div className="conv-list">{!convsReady && !convGroups.length ? <p className="empty" style={{padding:12}}>加载中…</p> : !convGroups.length ? <p className="empty" style={{padding:12}}>暂无会话，点上方「+ 新对话」</p> : convGroups.map((grp, gi) => <details className="conv-group" key={grp.id} open={gi === 0}>
      <summary className="conv-group-head"><span className="conv-folder" aria-hidden="true"/><strong>{grp.label}</strong><em>{(() => { const u = grp.items.filter((c) => { const k = `pi:seen:${c.id}:${c.role}:${c.seq}`; const seen = localStorage.getItem(k); return (!seen || c.updatedAt > seen) && c.count > 0; }).length; return u > 0 ? `${u} 未读` : relativeAge(grp.items[0]?.updatedAt); })()}</em><button className="conv-group-del" title="删除整组会话（移入回收站）" onClick={(e) => { e.stopPropagation(); deleteConvGroup(grp.label, grp.items); }}>✕</button></summary>
      <div className="conv-group-items">{grp.items.map((c) => { const active = ticket?.id === c.id && role === c.role && curSeq === c.seq; const busyNow = busyMap[`${c.id}:${c.role}`] || busyMap[`${c.id}:${c.role}#${c.seq}`]; const isNew = (() => { const k = `pi:seen:${c.id}:${c.role}:${c.seq}`; const seen = localStorage.getItem(k); return (!seen || c.updatedAt > seen) && c.count > 0; })(); return <div className="conv-row" key={`${c.id}:${c.role}:${c.seq}`}>{isNew && <u className="new-dot" title="有新回复"/>}{busyNow && <u className="busy-dot" title="生成中"/>}<button className={active ? "conv-item active" : "conv-item"} onClick={() => openConv(c)} onDoubleClick={(e) => { e.stopPropagation(); renameConversation(c); }} title={`${c.title ?? `${aliasMap[c.id] ?? c.id}${c.seq > 1 ? ` #${c.seq}` : ""}`}（双击重命名）`}><span className="conv-copy"><strong>{c.title ?? `${aliasMap[c.id] ?? c.id}${c.seq > 1 ? ` #${c.seq}` : ""}`}</strong></span><em className="conv-age">{relativeAge(c.updatedAt)}</em></button><button className="conv-pin" aria-label={`置顶 ${c.id} #${c.seq}`} onClick={() => togglePin(c)}>{isPinned(c) ? "★" : "☆"}</button><button className="conv-delete" aria-label={`删除 ${c.id} #${c.seq}`} onClick={() => deleteConv(c)}>×</button></div>; })}</div></details>)}</div>
      {trash.length > 0 && <details className="trash-panel"><summary>✕ 回收站 ({trash.length})</summary>
        {trash.map((x) => <div className="trash-row" key={x.file}><span>{x.id} · {x.role} #{x.seq}</span><button onClick={() => restoreConv(x.file)}>恢复</button><button className="ws-add" title="彻底删除" onClick={() => purgeConv(x.file)}>×</button></div>)}
      </details>}<div className="conv-resizer" onPointerDown={(e) => { const panel = document.querySelector(".conv-panel") as HTMLElement; const startX = e.clientX; const startW = panel.getBoundingClientRect().width; const move = (ev: PointerEvent) => { const w = Math.min(560, Math.max(220, startW + ev.clientX - startX)); panel.style.setProperty("--conv-w", `${w}px`); localStorage.setItem("pi:conv-w", String(w)); }; const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); }; window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); }}/></aside><div className="chat-main">{sseDown && <div className="sse-banner" role="status">⚠ 连接中断，正在重连 kernel…（期间界面不更新，操作会报错）</div>}<div className="chat-meta"><code>{ticket ? (aliasMap[ticket.id] ?? ticket.id) : "未选择工单"}</code>{ticket && busyList.includes(ticket.id) && <span className="pill warn" title="该工单有角色正在执行（可能在别的对话/看板触发）">⟳ 执行中</span>}<span>{ticket ? STAGE_NAME[ticket.stage] : "历史会话"}</span>{activeModel && <span role="button" title="点击修改当前模型的上下文长度（写入供应商配置）" style={{cursor:"pointer"}} onClick={async () => { if (!curModel) return; const prov = activeModel.split("/")[0]; const v = await uiPrompt(`修改 ${activeModel} 上下文长度（tokens）`, String(curModel.contextWindow ?? "")); if (v === null) return; try { const pv = await api<Provider[]>("/providers"); const p = pv.find((x) => x.name === prov); if (!p) throw new Error(`内置供应商 ${prov} 的上下文由 pi 注册表定义，请在供应商页自定义`); await api("/providers", { name: prov, baseUrl: p.baseUrl, api: p.api, models: p.models.map((x) => x.id === curModel.id ? { ...x, contextWindow: Number(v) || undefined } : x) }); } catch (e: any) { onError(e.message); } }}>{activeModel}{curModel?.contextWindow ? ` · ${(curModel.contextWindow/1000)}k ctx` : ""}</span>}<small className="wt-link" onClick={renameWorktree} title="点击设置工作区">{ticket ? (ticket.worktree ?? "⚠ 未钉 worktree，点击设置") : "从左侧选择历史，或先去工作流选择工单"}</small></div><div className="messages" ref={msgsRef} onScroll={(e) => { const el = e.currentTarget; setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 60); }}>{!history.length && <div className="hero-empty"><b>从当前阶段继续</b><span>角色只能使用右侧列出的工具，cwd 已钉定。</span></div>}{stageArts.length > 0 && <div className="stage-arts">{stageArts.map((sa) => <details className="stage-art" key={sa.stage} open={sa.stage === ticket?.stage}><summary>{sa.verdict ? <span className={`verdict-badge ${sa.verdict === "PASS" ? "pass" : "fail"}`}>{sa.verdict}</span> : "❏"} {STAGE_NAME[sa.stage as Stage] ?? sa.stage} 产物 <em>{new Date(sa.at).toLocaleString()}</em></summary><pre>{artExpanded[sa.stage] ? (sa.reply ?? "") : (sa.reply ?? "").slice(0, 1500)}{(sa.reply ?? "").length > 1500 && <button className="art-expand" onClick={(e) => { e.stopPropagation(); setArtExpanded((m) => ({ ...m, [sa.stage]: !m[sa.stage] })); }}>{artExpanded[sa.stage] ? "收起" : "展开全文"}</button>}</pre></details>)}</div>}{history.map((m, i) => m.who === "system" ? <div className="sys-note" key={i}>{m.text}</div> : <div className={m.who === "你" || m.who === "user" ? "message mine" : "message"} key={i}><strong>{m.who === "user" ? "你" : m.who}</strong>{(m as any).image && <img src={(m as any).image} className="msg-img"/>}{m.who === "user" ? <pre>{stripMemoryBlock(m.text)}</pre> : <div className="md-wrap"><div className="md-body" dangerouslySetInnerHTML={{ __html: renderMd(stripMemoryBlock(m.text)) }}/><button className="copy-btn msg-copy" data-copy-msg="已复制全文" title="复制全文">复制</button></div>}</div>)}{plan && <PlanCard title={plan.title || "执行计划"} steps={plan.steps}/>}{busy && <div className="live-block">{liveText && <div className="message"><strong>assistant</strong><pre>{liveText}▍</pre></div>}{(thinkBuf || liveTool) && <details open={!!liveText} className="think-box"><summary>{liveTool ? `工具 ${liveTool.split(" ")[0]}` : "思考中…"}</summary>{thinkBuf && <pre>{thinkBuf}</pre>}</details>}{!thinkBuf && !liveTool && !liveText && <div className="typing"><i/><i/><i/></div>}{busy && <span className="turn-elapsed">{(() => { const s = Math.floor((Date.now() - turnStartRef.current) / 1000); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s/60)} 分 ${s%60} 秒` : `${Math.floor(s/3600)} 小时 ${Math.floor(s%3600/60)} 分`; })()}</span>}</div>}{!busy && processLog.length > 0 && <details className="think-box proc-box" open><summary>本轮过程（{processLog.length}）</summary><pre>{processLog.map((r) => `[${new Date(r.ts).toLocaleTimeString()}] ${r.type} ${r.text}`).join("\n")}</pre></details>}</div>{queue.length > 0 && <div className="queue-card">
  <div className="queue-head"><span>⏳ 消息队列</span><em>{queue.length}</em></div>
  <div className="queue-list">{queue.map((qm, i) => <div className="queue-row" key={qm.id}>
    <i>{i + 1}</i>
    <span>{qm.text.slice(0, 40)}</span>
    <div className="queue-ops">
      <button className="steer-btn" title="立即插入当前对话（当前轮工具调用结束即送达，不等整个任务完成）" onClick={() => api("/prompt", { id: ticket!.id, role, message: qm.text, steer: true, msgId: qm.id }).then(() => setQueue((q) => q.filter((x) => x.id !== qm.id))).catch((e: any) => onError(e.message))}>⇥</button><button title="移到最前" disabled={i === 0} onClick={() => api("/queue/move", { id: ticket!.id, role, msgId: qm.id }).then(() => setQueue((q) => { const n = [...q]; const [m] = n.splice(i, 1); n.unshift(m); return n; })).catch((e: any) => onError(e.message))}>↑</button>
      <button title="移除" aria-label={`移除排队消息 ${qm.id}`} onClick={() => fetch(base + "/queue", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: ticket!.id, role, msgId: qm.id }) }).then(() => setQueue((q) => q.filter((x) => x.id !== qm.id))).catch((e: any) => onError(e.message))}>×</button>
    </div>
  </div>)}
  </div></div>}
{!atBottom && <button className="scroll-bottom-btn" title="滚动到底部" onClick={() => scrollToBottom()}>↓</button>}<div className="composer"><div className="composer-card"><div className="input-top-bar">{(() => {
              const cw = ctxUsage?.contextWindow || curModel?.contextWindow || 0;
              const used = ctxUsage?.tokens ?? 0;
              const edit = async () => {
                if (!curModel) return;
                const prov0 = activeModel?.split("/")[0] || curModel.provider;
                if (!prov0) return;
                const v = await uiPrompt(`编辑 ${activeModel} 上下文长度（tokens）`, String(curModel.contextWindow ?? ""));
                if (v === null) return;
                try {
                  const pv = await api<Provider[]>("/providers");
                  const pr = pv.find((x) => x.name === prov0);
                  if (!pr) throw new Error("内置供应商由 pi 注册表定义");
                  await api("/providers", { name: prov0, baseUrl: pr.baseUrl, api: pr.api, models: pr.models.map((x) => x.id === curModel.id ? { ...x, contextWindow: Number(v) || undefined } : x) });
                  window.dispatchEvent(new Event("pi:refresh"));
                  api<{ tokens: number | null; contextWindow: number; percent: number | null }>(`/context?id=${encodeURIComponent(ticket!.id)}&role=${role}${curSeq > 1 ? `&seq=${curSeq}` : ""}`).then((u) => setCtxUsage((prev) => (u.tokens === 0 && prev?.tokens ? { ...u, tokens: prev.tokens } : u))).catch((e: any) => onError(e.message));
                } catch (e: any) { onError(e.message); }
              };
              if (!cw) return <span className="ctx-usage" title="发送首条消息后显示用量；点击预设模型上下文长度" style={{ cursor: "pointer" }} onClick={edit}>ctx 待统计</span>;
              const pct = Math.min(100, (used / cw) * 100);
              const tier = pct > 80 ? " danger" : pct > 60 ? " warn" : "";
              const fmt = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : `${(n / 1000).toFixed(1)}k`;
            return <span className={`ctx-usage${tier}`} title={pct > 85 ? "上下文接近上限——建议点「+ 新对话」开新时间线（上下文重置）" : "点击编辑上下文长度"} style={{ cursor: "pointer" }} onClick={edit}>{fmt(used)} / {fmt(cw)} · 剩余 {fmt(cw-used)}</span>;
            })()}<span className="context-bar"><i className={(() => { const pct = ctxUsage?.percent ?? 0; return pct > 80 ? "danger" : pct > 60 ? "warn" : ""; })()} style={{ width: `${Math.min(100, ctxUsage?.percent ?? 0)}%` }}/></span></div><textarea disabled={!ticket} value={message} onChange={(e) => setMessage(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} onPaste={(e) => { const items = Array.from(e.clipboardData?.items ?? []); const img = items.find((i) => i.type.startsWith("image/")); if (img) { e.preventDefault(); const f = img.getAsFile(); if (!f) return; const rd = new FileReader(); rd.onload = () => setImgPreview(String(rd.result)); rd.readAsDataURL(f); } }} placeholder="输入消息... (Enter 发送，Shift+Enter 换行，可粘贴图片)" rows={1}/>{imgPreview && <div className="img-preview"><img src={imgPreview} alt="粘贴的图片预览"/><button aria-label="移除图片" onClick={() => setImgPreview("")}>×</button></div>}<div className="composer-tools"><select aria-label="模型" value={modelRef} onChange={(e) => { setModelRef(e.target.value); localStorage.setItem("pi:model", e.target.value); const g2 = groups.flatMap((x) => x.models.map((m) => ({ ...m, provider: x.provider }))).find((m) => `${m.provider}/${m.id}` === e.target.value); const lv = g2?.levels ?? ["high"]; setThinking(lv.includes("high") ? "high" : lv[lv.length - 1]); }} className="think-select">{groups.map((g) => <optgroup key={g.provider} label={g.provider}>{g.models.map((m) => <option key={m.id} value={`${g.provider}/${m.id}`}>{m.name}</option>)}</optgroup>)}</select><select aria-label="思考级别" value={thinking} onChange={(e) => setThinking(e.target.value)} className="think-select">{(curModel?.levels ?? ["high"]).map((x) => <option key={x} value={x}>{x === "off" ? "思考关" : x}</option>)}</select>{busy && <button className="stop-btn" onClick={stop}>停止</button>}<button className="send-btn" disabled={!ticket || (!message.trim() && !imgPreview)} onClick={send} aria-label={busy ? "插话排队" : "发送"} title={busy ? "插话：本轮完成后自动送达" : "发送（Enter）"}>{busy ? "⇥" : "↑"}</button></div></div></div></div>
    {ask && <div className={`gate-float ask-card${ask.expired ? " expired" : ""}`} style={{ bottom: 64 }}>
      <div className="gate-float-head"><span className="gate-dot" aria-hidden="true"/>Agent 请你确认{ask.expired && <em className="ask-expired-note">已超时，已按拒绝处理</em>}<button className="toast-x" aria-label="关闭" onClick={() => setAsk(null)}>×</button></div>
      <div className="gate-float-body" style={{ color: "var(--accent)", whiteSpace: "pre-wrap" }}>{ask.question}</div>
      {ask.detail && <pre className="ask-detail">{ask.detail}</pre>}
      {!ask.expired && ask.expiresAt && (() => { const remain = Math.max(0, Math.ceil(((ask.expiresAt as number) - Date.now()) / 1000)); const pct = Math.max(0, Math.min(100, Math.round((remain / 90) * 100))); return <div className="ask-countdown" title="90 秒内不答复将自动按拒绝处理"><i style={{ width: pct + "%" }}/>剩 {remain}s 自动拒绝</div>; })()}
      {ask.options.length > 0 && <div className="ask-opts">{ask.options.map((o) => <button key={o} className="ask-opt" disabled={ask.expired} onClick={() => { api("/ask", { id: ask.id, answer: o }).then(() => setAsk(null)).catch((e: any) => onError(e.message)); }}>{o}</button>)}</div>}
      {!ask.expired && <div className="ask-input-row"><input value={askText} onChange={(e) => setAskText(e.target.value)} placeholder="自定义答案…" onKeyDown={(e) => { if (e.key === "Enter" && askText.trim()) { api("/ask", { id: ask.id, answer: askText.trim() }).then(() => { setAsk(null); setAskText(""); }).catch((err: any) => onError(err.message)); } }}/><button className="primary" disabled={!askText.trim()} onClick={() => { api("/ask", { id: ask.id, answer: askText.trim() }).then(() => { setAsk(null); setAskText(""); }).catch((err: any) => onError(err.message)); }}>发送</button></div>}
    </div>}
    <aside className="role-panel"><h3>执行角色</h3><select value={role} onChange={(e) => setRole(e.target.value)}>{Object.entries(roles).map(([k, v]) => <option value={k} key={k}>{v.displayName}</option>)}</select>{cfg && <><label>边界</label><div className="chips">{cfg.tools.map((t) => { const nm = typeof t === "string" ? t : t.name; const ask = typeof t === "object" && t.ask; return <code key={nm}>{nm}{ask ? " ?" : ""}</code>; })}</div><label>工作目录</label><p className="path">{cfg.cwd}</p><label>模式</label><p>{cfg.readOnly ? "只读" : "可写（受阶段门控）"}</p></>}</aside>
  </section>;
}
