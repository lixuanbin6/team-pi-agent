// Chat.tsx — v8-P4 容器（ChatPage）：会话线管理/流式态/ask 卡；渲染拆 ConvPanel/MessageList/Composer/Bubble，SSE 拆 useStream
import { useEffect, useMemo, useRef, useState } from "react";
import { api, base } from "../api";
import { uiConfirm, uiPrompt, uiPick } from "../ui";
import type { Conv, ModelGroup } from "../ui";
import type { Ticket } from "../model";
import type { PlanStep } from "./PlanCard";
import { stripPlanLiveShared } from "./chat/stream-shared";
import { STAGE_NAME, stripMemoryBlock } from "../lib";
import { useApp } from "../state/AppContext";
import { useChatStore } from "../stores/chat";
import { ConvPanel } from "./chat/ConvPanel";
import { MessageList } from "./chat/MessageList";
import { Composer } from "./chat/Composer";
import { useStream } from "./chat/useStream";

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
  const [history, setHistory] = useState<{ who: string; text: string; image?: string }[]>([]);
  const [convs, setConvs] = useState<Conv[]>([]);
  const [convsReady, setConvsReady] = useState(false);
  const [curSeq, setCurSeq] = useState(0);
  const [query, setQuery] = useState("");
  const activeKey = useRef("");
  const refreshConvs = () => api<Conv[]>("/conversations").then((d) => { setConvs(d); setConvsReady(true); }).catch((e: any) => onError(e.message));
  useEffect(() => { refreshConvs(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (atBottom && history.length) scrollToBottom(false); }, [history.length]); // eslint-disable-line react-hooks/exhaustive-deps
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
  useEffect(() => { if (ticket?.id) loadDraft(`${ticket.id}:${role}:auto`); }, [ticket?.id, role]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setHistory([]); setCurSeq(0); if (!ticket?.id) return;
    // 防串台：快速切换会话时，过期响应（旧会话的 /history）不得覆盖新会话的消息
    let cancelled = false;
    api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string; model?: string }; busy?: boolean }>(`/history?id=${encodeURIComponent(ticket.id)}&role=${role}`).then((d) => {
      if (cancelled) return;
      setHistory((() => {
        const msgs = d.msgs ?? [];
        const pu = pendingUserRef.current;
        if (!pu) return msgs;
        if (msgs.some((m) => m.who === "你" && m.text === pu.text)) { pendingUserRef.current = null; return msgs; }
        return [...msgs, { who: "你", text: pu.text } as any];
      })());
      if (d.streaming) { setBusy(true); setThinkBuf(stripPlanLiveShared(stripMemoryBlock(d.streaming.text))); if (d.streaming.model) setActiveModel(d.streaming.model); }
      else setBusy(false);
    }).catch((e: any) => { if (!cancelled) onError(e.message); });
    return () => { cancelled = true; };
  }, [ticket?.id, role]); // eslint-disable-line react-hooks/exhaustive-deps
  const openConv = (() => { let seqStamp = 0; return async (c: Conv) => { const my = ++seqStamp; saveDraft(); // 切线先清上一条的流式残留，防串显示
    setThinkBuf(""); setLiveText(""); setLiveTool(""); deltaBuf.current = ""; loadDraft(`${c.id}:${c.role}:${c.seq}`); try { await api("/conversations/select", { id: c.id, role: c.role, seq: c.seq }).catch((e: any) => { if (String(e.message).includes("会话不存在")) { refreshConvs(); throw new Error("该会话已删除，列表已刷新"); } throw e; }); localStorage.setItem(`pi:seen:${c.id}:${c.role}:${c.seq}`, c.updatedAt); onSelectTicket(c.id); setRole(c.role); const h = await api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string } }>(`/history?id=${encodeURIComponent(c.id)}&role=${c.role}&seq=${c.seq}`); if (my !== seqStamp) return; setHistory(h.msgs ?? []); setCurSeq(c.seq);
          if (h.streaming) { setBusy(true); setThinkBuf(stripPlanLiveShared(stripMemoryBlock(h.streaming.text))); } } catch (e: any) { onError(e.message); } };})();
  // ponytail: 会话选中态持久化（id+role+seq），刷新后精确恢复到原对话线，不再乱跳
  const restoreKey = `pi:lastConv:${project}`;
  const jumpTarget = ticket?.id ? `${ticket.id}:${role}` : "";
  useEffect(() => {
    if (!convsReady) return;
    const jump = jumpTarget ? convs.find((c) => `${c.id}:${c.role}` === jumpTarget) : undefined;
    const saved = localStorage.getItem(restoreKey);
    const mine = saved ? convs.find((c) => `${c.id}:${c.role}:${c.seq}` === saved) : undefined;
    const fallback = convs.filter((c) => !c.channel)[0];
    const target = jump ?? mine ?? fallback;
    if (target) openConv(target);
    else if (saved) localStorage.removeItem(restoreKey);
  }, [convsReady]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (ticket?.id && convsReady) localStorage.setItem(restoreKey, `${ticket.id}:${role}:${curSeq || 1}`); }, [ticket?.id, role, curSeq, convsReady]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!ticket && convs.length) { openConv(convs[0]); return; }
    if (!ticket || busy) return;
    const mine = convs.filter((c) => c.id === ticket.id && c.role === role);
    if (!mine.length) return;
    const cur = mine.find((c) => c.seq === curSeq);
    if (cur && !cur.count && localStorage.getItem("pi:lastConvClear") === `${ticket.id}:${role}`) return;
    if ((curSeq === 0 || (cur && cur.count === 0)) && mine.some((c) => c.count > 0)) {
      const best = mine.filter((c) => c.count > 0).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      openConv(best);
    }
  }, [convs, ticket?.id, role]); // eslint-disable-line react-hooks/exhaustive-deps
  const deleteConv = async (c: Conv) => { if (!(await uiConfirm(`删除会话 ${c.id}${c.seq > 1 ? ` #${c.seq}` : ""}？（移入回收站，可在会话面板底部「回收站」恢复）`, { danger: true }))) return; try { const r = await fetch(base + "/conversations", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: c.id, role: c.role, seq: c.seq }) }); const d = await r.json(); if (!r.ok && r.status !== 404) throw new Error(d.error ?? "删除失败"); if (ticket?.id === c.id && role === c.role && curSeq === c.seq) { setHistory([]); setCurSeq(0); } await refreshConvs(); await refreshTrash(); } catch (e: any) { onError(e.message); } };
  const deleteConvGroup = async (label: string, items: Conv[]) => { if (!(await uiConfirm(`删除分组「${label}」下全部 ${items.length} 个会话？（移入回收站，可恢复）`, { danger: true }))) return; let ok = 0; for (const c of items) { try { const r = await fetch(base + "/conversations", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: c.id, role: c.role, seq: c.seq }) }); if (r.ok || r.status === 404) ok++; } catch {} } if (ticket && items.some((c) => c.id === ticket.id && c.role === role)) { setHistory([]); setCurSeq(0); } await refreshConvs(); await refreshTrash(); onError(`已删除 ${ok}/${items.length} 条`, "info"); };
  const [trash, setTrash] = useState<{ file: string; id: string; role: string; seq: number }[]>([]);
  const refreshTrash = () => api<{ file: string; id: string; role: string; seq: number }[]>("/trash").then(setTrash).catch((e: any) => onError(e.message));
  useEffect(() => { refreshTrash(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const purgeConv = async (f: string) => { if (!(await uiConfirm("从回收站彻底删除？（不可恢复）", { danger: true }))) return; try { await fetch(base + "/trash", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ file: f }) }); await refreshTrash(); } catch (e: any) { onError(e.message); } };
  const restoreConv = async (f: string) => { try { const r = await api<{ id: string; role: string; seq: number }>("/trash/restore", { file: f }); await refreshConvs(); await refreshTrash(); await openConv({ id: r.id, role: r.role, seq: r.seq, count: 0, updatedAt: "", preview: "" }); } catch (e: any) { onError(e.message); } };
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
  const pinnedKey = (c: Conv) => `pi:pinned:${c.id}:${c.role}:${c.seq}`;
  const isPinned = (c: Conv) => localStorage.getItem(pinnedKey(c)) === "1";
  const togglePin = (c: Conv) => { const k = pinnedKey(c); localStorage.setItem(k, localStorage.getItem(k) === "1" ? "0" : "1"); refreshConvs(); };
  const shownConvs = convs.filter((c) => {
    const t = stateTickets[c.id];
    if (t?.archived) return false;
    const q = query.trim().toLowerCase();
    const matchQ = `${c.title ?? ""} ${c.id} ${c.role} ${c.preview}`.toLowerCase().includes(q);
    return q ? matchQ : c.project === project;
  });
  const convGroups = useMemo(() => {
    const g = new Map<string, { label: string; items: Conv[] }>();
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
  }, [shownConvs, aliasMap]); // eslint-disable-line react-hooks/exhaustive-deps
  const [liveTool, setLiveTool] = useState("");
  const pendingUserRef = useRef<{ text: string } | null>(null);
  const [turnElapsed, setTurnElapsed] = useState(0);
  const [busyMap, setBusyMap] = useState<Record<string, boolean>>({});
  const turnStartRef = useRef(Date.now());
  useEffect(() => { if (busy) turnStartRef.current = Date.now(); }, [busy, ticket?.id, role]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!busy) return; const iv = setInterval(() => setTurnElapsed((n) => n + 1), 1000); return () => clearInterval(iv); }, [busy]); // live 计时重绘
  const [processLog, setProcessLog] = useState<{ type: string; text: string; ts: number }[]>([]);
  useEffect(() => { if (busy) setProcessLog([]); }, [busy]);
  const [ask, setAsk] = useState<{ id: string; question: string; options: string[]; detail?: string; expiresAt?: number; expired?: boolean } | null>(null);
  const [askText, setAskText] = useState("");
  const [, setAskTick] = useState(0);
  useEffect(() => { if (!ask || ask.expired || !ask.expiresAt) return; const iv = setInterval(() => setAskTick((n) => n + 1), 1000); return () => clearInterval(iv); }, [ask?.id, ask?.expired, ask?.expiresAt]);
  const [liveText, setLiveText] = useState("");
  const deltaBuf = useRef("");
  const [plan, setPlan] = useState<{ title: string; steps: PlanStep[] } | null>(null);
  const [queue, setQueue] = useState<{ id: string; text: string }[]>([]);
  const [imgPreview, setImgPreview] = useState<string>("");
  const [stageArts, setStageArts] = useState<{ stage: string; verdict?: string; reply?: string; at: string }[]>([]);
  const [artExpanded, setArtExpanded] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!ticket?.id) { setStageArts([]); return; }
    api<Record<string, { verdict?: string; reply?: string; at: string }>>(`/artifacts?id=${encodeURIComponent(ticket.id)}`).then((d) => {
      setStageArts(Object.entries(d).filter(([, a]) => a.reply).map(([stage, a]) => ({ stage, verdict: a.verdict, reply: a.reply, at: a.at })).sort((a, b) => b.at.localeCompare(a.at)));
    }).catch(() => setStageArts([]));
  }, [ticket?.id, ticket?.stage]); // eslint-disable-line react-hooks/exhaustive-deps
  const [ctxUsage, setCtxUsage] = useState<{ tokens: number | null; contextWindow: number; percent: number | null } | null>(null);
  const sendingRef = useRef(false);
  const sseDown = useChatStore((s) => s.sseDown);
  const setSseDown = useChatStore((s) => s.setSseDown);
  // ponytail: 统一轮询——busy 3s 拉 history+queue+ctx，idle 10s 只拉 history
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
        if (d.streaming) { setBusy(true); setThinkBuf(stripPlanLiveShared(stripMemoryBlock(d.streaming.text))); if (d.streaming.model) setActiveModel(d.streaming.model); }
        else if (!sendingRef.current) setBusy(false);
      }).catch(() => {});
      if (busy) {
        api<{ id: string; text: string }[]>(`/queue?${base0}`).then(setQueue).catch(() => {});
        api<{ tokens: number | null; contextWindow: number; percent: number | null }>(`/context?${base0}`).then((u) => setCtxUsage((prev) => (u.tokens === 0 && prev?.tokens ? { ...u, tokens: prev.tokens } : u))).catch(() => {});
      } else setQueue([]);
    };
    tick();
    const iv = setInterval(tick, busy ? 3000 : 10000);
    return () => clearInterval(iv);
  }, [ticket?.id, role, busy, curSeq]); // eslint-disable-line react-hooks/exhaustive-deps
  // v8-P4：SSE 订阅迁 useStream（连接仍在 lib/sse 单例）
  useStream({
    activeKey, turnStartRef, deltaBuf, sendingRef,
    setBusyMap, setBusy, setActiveModel, setLiveTool, setThinkBuf, setLiveText,
    setPlan, setAsk, setProcessLog, setHistory, setSseDown, onError,
  });
  useEffect(() => {
    const pull = () => api<ModelGroup[]>("/models").then(setGroups).catch((e: any) => onError(e.message));
    pull();
    window.addEventListener("pi:refresh", pull);
    return () => window.removeEventListener("pi:refresh", pull);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!groups.length) return;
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
  }, [groups, role, roles]); // eslint-disable-line react-hooks/exhaustive-deps
  const curModel = groups.flatMap((g) => g.models.map((m) => ({ ...m, provider: g.provider }))).find((m) => `${m.provider}/${m.id}` === modelRef);
  const send = async () => {
    if (!ticket || (!message.trim() && !imgPreview)) return;
    const q = message;
    setMessage(""); setImgPreview(""); if (draftKey.current) localStorage.removeItem(`pi:draft:${draftKey.current}`); setBusy(true);
    if (q.trim() === "/clear" || q.trim() === "/clear --history") {
      try {
        const r = await api<{ cleared: boolean; seq: number }>("/prompt", { id: ticket.id, role, message: q, seq: curSeq || undefined });
        if (r.cleared) { setHistory([]); setCurSeq(r.seq); setThinkBuf(""); localStorage.setItem("pi:lastConvClear", `${ticket.id}:${role}`); }
      } catch (e: any) { onError(e.message); }
      setBusy(false); refreshConvs();
      return;
    }
    setHistory((h) => [...h, { who: "你", text: q, image: imgPreview || undefined }]);
    try {
      sendingRef.current = true;
      await api<{ reply: string; queued?: boolean }>("/prompt", { id: ticket.id, role, message: q, thinking, model: modelRef || undefined, image: imgPreview || undefined, seq: curSeq || undefined });
    } catch (e: any) { onError(e.message); setBusy(false); }
    finally { sendingRef.current = false; refreshConvs(); }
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
  const refreshCtx = () => { if (!ticket) return; api<{ tokens: number | null; contextWindow: number; percent: number | null }>(`/context?id=${encodeURIComponent(ticket.id)}&role=${role}${curSeq > 1 ? `&seq=${curSeq}` : ""}`).then((u) => setCtxUsage((prev) => (u.tokens === 0 && prev?.tokens ? { ...u, tokens: prev.tokens } : u))).catch((e: any) => onError(e.message)); };
  const onSteer = (text: string, msgId: string) => { if (!ticket) return; api("/prompt", { id: ticket.id, role, message: text, steer: true, msgId }).then(() => setQueue((q) => q.filter((x) => x.id !== msgId))).catch((e: any) => onError(e.message)); };
  const onQueueMove = (i: number, msgId: string) => { if (!ticket) return; api("/queue/move", { id: ticket.id, role, msgId }).then(() => setQueue((q) => { const n = [...q]; const [m] = n.splice(i, 1); n.unshift(m); return n; })).catch((e: any) => onError(e.message)); };
  const onQueueRemove = (msgId: string) => { if (!ticket) return; fetch(base + "/queue", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: ticket.id, role, msgId }) }).then(() => setQueue((q) => q.filter((x) => x.id !== msgId))).catch((e: any) => onError(e.message)); };

  return <section className="page chat-layout">
    <ConvPanel
      convsReady={convsReady} convGroups={convGroups} query={query} setQuery={setQuery}
      newConversation={newConversation} deleteConvGroup={deleteConvGroup}
      openConv={openConv} renameConversation={renameConversation} deleteConv={deleteConv}
      togglePin={togglePin} isPinned={isPinned}
      trash={trash} restoreConv={restoreConv} purgeConv={purgeConv}
      busyMap={busyMap} aliasMap={aliasMap} ticket={ticket} role={role} curSeq={curSeq}
    />
    <div className="chat-main">
      {sseDown && <div className="sse-banner" role="status">⚠ 连接中断，正在重连 kernel…（期间界面不更新，操作会报错）</div>}
      <div className="chat-meta">
        <code>{ticket ? (aliasMap[ticket.id] ?? ticket.id) : "未选择工单"}</code>
        {ticket && busyList.includes(ticket.id) && <span className="pill warn" title="该工单有角色正在执行（可能在别的对话/看板触发）">⟳ 执行中</span>}
        <span>{ticket ? STAGE_NAME[ticket.stage] : "历史会话"}</span>
        {activeModel && <span role="button" title="点击修改当前模型的上下文长度（写入供应商配置）" style={{ cursor: "pointer" }} onClick={async () => {
          if (!curModel) return;
          const prov = activeModel.split("/")[0];
          const v = await uiPrompt(`修改 ${activeModel} 上下文长度（tokens）`, String(curModel.contextWindow ?? ""));
          if (v === null) return;
          try {
            const pv = await api<import("../ui").Provider[]>("/providers");
            const p = pv.find((x) => x.name === prov);
            if (!p) throw new Error(`内置供应商 ${prov} 的上下文由 pi 注册表定义，请在供应商页自定义`);
            await api("/providers", { name: prov, baseUrl: p.baseUrl, api: p.api, models: p.models.map((x) => x.id === curModel.id ? { ...x, contextWindow: Number(v) || undefined } : x) });
          } catch (e: any) { onError(e.message); }
        }}>{activeModel}{curModel?.contextWindow ? ` · ${(curModel.contextWindow / 1000)}k ctx` : ""}</span>}
        <small className="wt-link" onClick={renameWorktree} title="点击设置工作区">{ticket ? (ticket.worktree ?? "⚠ 未钉 worktree，点击设置") : "从左侧选择历史，或先去工作流选择工单"}</small>
      </div>
      <MessageList
        history={history} stageArts={stageArts} artExpanded={artExpanded} setArtExpanded={setArtExpanded}
        ticket={ticket} plan={plan} busy={busy} liveText={liveText} thinkBuf={thinkBuf} liveTool={liveTool}
        turnStartRef={turnStartRef} processLog={processLog} msgsRef={msgsRef} setAtBottom={setAtBottom}
        queue={queue} setQueue={setQueue} role={role} onError={onError}
        onSteer={onSteer} onQueueMove={onQueueMove} onQueueRemove={onQueueRemove}
      />
      {!atBottom && <button className="scroll-bottom-btn" title="滚动到底部" onClick={() => scrollToBottom()}>↓</button>}
      <Composer
        message={message} setMessage={setMessage} send={send} busy={busy} ticket={ticket}
        imgPreview={imgPreview} setImgPreview={setImgPreview} ctxUsage={ctxUsage} curModel={curModel}
        activeModel={activeModel} modelRef={modelRef} setModelRef={setModelRef}
        thinking={thinking} setThinking={setThinking} groups={groups} role={role} curSeq={curSeq}
        onError={onError} stop={stop} onCtxRefresh={refreshCtx}
      />
      {ask && <div className={`gate-float ask-card${ask.expired ? " expired" : ""}`} style={{ bottom: 64 }}>
        <div className="gate-float-head"><span className="gate-dot" aria-hidden="true"/>Agent 请你确认{ask.expired && <em className="ask-expired-note">已超时，已按拒绝处理</em>}<button className="toast-x" aria-label="关闭" onClick={() => setAsk(null)}>×</button></div>
        <div className="gate-float-body" style={{ color: "var(--accent)", whiteSpace: "pre-wrap" }}>{ask.question}</div>
        {ask.detail && <pre className="ask-detail">{ask.detail}</pre>}
        {!ask.expired && ask.expiresAt && (() => { const remain = Math.max(0, Math.ceil(((ask.expiresAt as number) - Date.now()) / 1000)); const pct = Math.max(0, Math.min(100, Math.round((remain / 90) * 100))); return <div className="ask-countdown" title="90 秒内不答复将自动按拒绝处理"><i style={{ width: pct + "%" }}/>剩 {remain}s 自动拒绝</div>; })()}
        {ask.options.length > 0 && <div className="ask-opts">{ask.options.map((o) => <button key={o} className="ask-opt" disabled={ask.expired} onClick={() => { api("/ask", { id: ask.id, answer: o }).then(() => setAsk(null)).catch((e: any) => onError(e.message)); }}>{o}</button>)}</div>}
        {!ask.expired && <div className="ask-input-row"><input value={askText} onChange={(e) => setAskText(e.target.value)} placeholder="自定义答案…" onKeyDown={(e) => { if (e.key === "Enter" && askText.trim()) { api("/ask", { id: ask.id, answer: askText.trim() }).then(() => { setAsk(null); setAskText(""); }).catch((err: any) => onError(err.message)); } }}/><button className="primary" disabled={!askText.trim()} onClick={() => { api("/ask", { id: ask.id, answer: askText.trim() }).then(() => { setAsk(null); setAskText(""); }).catch((err: any) => onError(err.message)); }}>发送</button></div>}
      </div>}
    </div>
    <aside className="role-panel"><h3>执行角色</h3><select value={role} onChange={(e) => setRole(e.target.value)}>{Object.entries(roles).map(([k, v]) => <option value={k} key={k}>{v.displayName}</option>)}</select>{cfg && <><label>边界</label><div className="chips">{cfg.tools.map((t) => { const nm = typeof t === "string" ? t : t.name; const ask2 = typeof t === "object" && t.ask; return <code key={nm}>{nm}{ask2 ? " ?" : ""}</code>; })}</div><label>工作目录</label><p className="path">{cfg.cwd}</p><label>模式</label><p>{cfg.readOnly ? "只读" : "可写（受阶段门控）"}</p></>}</aside>
  </section>;
}
