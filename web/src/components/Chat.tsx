// Chat.tsx — v8-P4 容器（ChatPage）：会话线管理/流式态/ask 卡；渲染拆 ConvPanel/MessageList/Composer/Bubble，SSE 拆 useStream
import { useEffect, useMemo, useRef, useState } from "react";
import { api, base, authHeaders } from "../api";
import { uiConfirm, uiPrompt, uiPick } from "../ui";
import { setChatCmdRef } from "../lib/chat-cmds";
import type { Conv, ModelGroup } from "../ui";
import type { Ticket } from "../model";
import type { PlanStep } from "./PlanCard";
import { planFromHistoryStream } from "./PlanCard";
import { stripPlanLiveShared } from "./chat/stream-shared";
import { STAGE_NAME, stripMemoryBlock } from "../lib";
import { useApp } from "../state/AppContext";
import { useChatStore } from "../stores/chat";
import { ConvPanel } from "./chat/ConvPanel";
import { MessageList } from "./chat/MessageList";
import { Composer } from "./chat/Composer";
import { useStream } from "./chat/useStream";
import { exportChatMd } from "./chat/export-md";
import { TokenCapsules } from "./chat/TokenCapsules";

export function Chat({ ticket, aliasMap, initialRole = "" }: { ticket?: Ticket; aliasMap: Record<string, string>; initialRole?: string }) {
  const { project, tickets: stateTickets, roles, busyList, onSelectTicket, onRefresh, onError } = useApp();
  const [role, setRole] = useState(initialRole || localStorage.getItem("pi:chatRole") || "analyst");
  // PC-1 4.3：当前会话（id+role）登记给 ⌘K 面板——模块级单例（lib/chat-cmds），换线/卸载即更新，不经 props 下钻
  useEffect(() => {
    setChatCmdRef(ticket ? { id: ticket.id, role } : null);
    return () => setChatCmdRef(null);
  }, [ticket?.id, role]);
  useEffect(() => { if (initialRole) setRole(initialRole); }, [initialRole]); // 看板跳转带角色
  useEffect(() => { localStorage.setItem("pi:chatRole", role); }, [role]); // 记住上次角色；重进对话页不再被残留 roleHack 拽走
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
  // 用户显式选过模型后，本页实例不再自动重解析（旧实现每次 role/groups 变化都按 pi:model 重设，
  // 且 /settings 异步返回时用过期闭包里的旧值覆盖刚选的新模型 —— 「选了又弹回 5.4」的根因）
  const modelPickedRef = useRef(false);
  const pickModelRef = (v: string) => { modelPickedRef.current = true; setModelRef(v); };
  const [activeModel, setActiveModel] = useState("");
  const [groups, setGroups] = useState<ModelGroup[]>([]);
  const [history, setHistory] = useState<{ who: string; text: string; image?: string }[]>([]);
  const [convs, setConvs] = useState<Conv[]>([]);
  const [convsReady, setConvsReady] = useState(false);
  const [curSeq, setCurSeq] = useState(0);
  const [query, setQuery] = useState("");
  const activeKey = useRef("");
  // ponytail: 换线守卫——viewKey 是当前视图线（id:role:seq），旧线的 /history 响应与 SSE 直播帧对不上就丢（串台根治）
  const viewKey = useRef("");
  const openedTicket = useRef(""); // 最近一次由 openConv 打开的工单：外部 selected 变化才自动对线，不抢恢复/点列表
  const lastJumpTicket = useRef("");
  const didRestore = useRef(false);
  useEffect(() => { if (initialRole) didRestore.current = false; }, [initialRole]); // 显式跳转：允许恢复 effect 按新角色重跑一次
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
  useEffect(() => {
    activeKey.current = ticket ? `${ticket.id}:${role}${curSeq > 1 ? `#${curSeq}` : ""}` : "";
    // viewKey 不在这里写：openConv 已占坑到目标 seq；用 stale curSeq 覆写会把 :2 打回 :1（lastConv 记错线、高亮丢失）
  }, [ticket?.id, role, curSeq]); // eslint-disable-line react-hooks/exhaustive-deps
  // 草稿由 openConv 按 `${id}:${role}:${seq}` 存取；这里不再用 :auto 抢 draftKey（会丢正在输入的草稿）
  // 换工单/角色：立即清视图。历史由 openConv 带 seq 拉——这里不再无 seq 抢跑（与 openConv 竞速=串台/错 seq）
  useEffect(() => {
    pendingUserRef.current = null;
    setHistory([]); setCurSeq(0); setBusy(false);
    setThinkBuf(""); setLiveText(""); setLiveTool(""); deltaBuf.current = "";
    setPlan(null); // 换线清上一条计划；openConv 拉 history 后再恢复
    if (!ticket?.id) { viewKey.current = ""; activeKey.current = ""; }
  }, [ticket?.id, role]); // eslint-disable-line react-hooks/exhaustive-deps
  // ponytail: 打开会话线——seqStamp 保证最后一次点击赢；onSelectTicket/setRole 也吃守卫（否则旧 select 迟到会把工单拽回去）
  const openConv = (() => {
    let seqStamp = 0;
    return async (c: Conv) => {
      const my = ++seqStamp;
      // 已停在这条线上就不重拉（双击/恢复重复触发）
      if (ticket?.id === c.id && role === c.role && curSeq === c.seq && viewKey.current === `${c.id}:${c.role}:${c.seq}`) return;
      openedTicket.current = c.id;
      viewKey.current = `${c.id}:${c.role}:${c.seq}`; // 先占坑：后到的旧 select/旧 history 一律作废
      activeKey.current = `${c.id}:${c.role}${c.seq > 1 ? `#${c.seq}` : ""}`;
      saveDraft();
      setThinkBuf(""); setLiveText(""); setLiveTool(""); deltaBuf.current = "";
      loadDraft(`${c.id}:${c.role}:${c.seq}`);
      try {
        await api("/conversations/select", { id: c.id, role: c.role, seq: c.seq }).catch((e: any) => {
          if (String(e.message).includes("会话不存在")) { refreshConvs(); throw new Error("该会话已删除，列表已刷新"); }
          throw e;
        });
        if (my !== seqStamp) return; // 用户已点别的线
        if (viewKey.current !== `${c.id}:${c.role}:${c.seq}`) return; // 跨渲染竞速：新点击已覆盖 viewKey
        localStorage.setItem(`pi:seen:${c.id}:${c.role}:${c.seq}`, c.updatedAt);
        onSelectTicket(c.id);
        setRole(c.role);
        const h = await api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string } }>(`/history?id=${encodeURIComponent(c.id)}&role=${c.role}&seq=${c.seq}`);
        if (my !== seqStamp) return;
        if (viewKey.current !== `${c.id}:${c.role}:${c.seq}`) return;
        setHistory(h.msgs ?? []);
        setCurSeq(c.seq);
        const restored = planFromHistoryStream(h.msgs ?? [], h.streaming?.text); // 刷新/切线恢复：历史没有再抽 streaming（SSE planBuf 已空）
        if (restored) setPlan(restored);
        if (h.streaming) { setBusy(true); setThinkBuf(stripPlanLiveShared(stripMemoryBlock(h.streaming.text))); }
        else setBusy(false);
      } catch (e: any) { if (my === seqStamp && viewKey.current === `${c.id}:${c.role}:${c.seq}`) onError(e.message); }
    };
  })();
  // ponytail: 刷新恢复——lastConv 记 id:role:seq；lastTicket 的工单优先（看板选 B 不能被 lastConv 拽回 A）。
  // 等 workspace 名到位再查 restoreKey；等工单快照到位再定目标，不再 openConv(convs[0]) 抢跑（乱跳根源）。
  useEffect(() => {
    if (didRestore.current || !convsReady || !project) return;
    const last = localStorage.getItem("pi:lastTicket") ?? "";
    if (last && !Object.keys(stateTickets).length) return; // 等工单表
    didRestore.current = true;
    const saved = localStorage.getItem(`pi:lastConv:${project}`) ?? "";
    const savedConv = saved ? convs.find((c) => `${c.id}:${c.role}:${c.seq}` === saved) : undefined;
    const tid = ticket?.id;
      // 看板带显式角色跳转（initialRole 非空）：恢复 effect 不得把角色拽回 lastConv 的角色——
      //   5019 实测：定性后 onChat(id,"developer") 挂载即 developer，却被 savedConv(riskbot 线) openConv 拽回 riskbot
      if (initialRole) {
        const mine = (tid ? convs.filter((c) => c.id === tid) : convs).filter((c) => c.role === initialRole && !c.channel);
        const best = mine.filter((c) => c.count > 0).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ?? mine[0];
        if (best) openConv(best); // 没有该角色的会话就留空（新对话），不借用别的角色的线
        return;
      }
    if (savedConv && tid && savedConv.id !== tid) {
      // lastTicket 与 lastConv 不同票：跟 lastTicket；这张票没线就空着，不拽回旧票
      const pool = convs.filter((c) => c.id === tid && !c.channel);
      const best = pool.slice().sort((a, b) => (Number(b.count > 0) - Number(a.count > 0)) || b.updatedAt.localeCompare(a.updatedAt))[0];
      if (best) openConv(best);
      return;
    }
    if (savedConv) { openConv(savedConv); return; }
    const pool = (tid ? convs.filter((c) => c.id === tid) : convs).filter((c) => !c.channel);
    const best = pool.slice().sort((a, b) => (Number(b.count > 0) - Number(a.count > 0)) || b.updatedAt.localeCompare(a.updatedAt))[0];
    if (best) openConv(best);
    else if (saved) localStorage.removeItem(`pi:lastConv:${project}`);
  }, [convsReady, project, ticket?.id, convs, stateTickets, initialRole]); // eslint-disable-line react-hooks/exhaustive-deps
  // lastConv 直接写 viewKey（id:role:seq）——不用可能还是旧值的 curSeq 拼串（刷新恢复乱跳）
  useEffect(() => {
    if (!project || !ticket?.id) return;
    const k = viewKey.current;
    if (!k || !k.startsWith(`${ticket.id}:`)) return;
    localStorage.setItem(`pi:lastConv:${project}`, k);
  }, [ticket?.id, role, curSeq, project]); // eslint-disable-line react-hooks/exhaustive-deps
  // 外部换工单（看板/闸门/刷新 lastTicket）→ 对到该工单当前角色最新的非空线。
  // openConv 自己打开的票不抢；恢复完成前不抢。
  useEffect(() => {
    if (!didRestore.current || !convsReady) return;
    const tid = ticket?.id ?? "";
    if (lastJumpTicket.current === tid) return;
    lastJumpTicket.current = tid;
    if (!tid) { openedTicket.current = ""; return; }
    if (openedTicket.current === tid) return;
    const mine = convs.filter((c) => c.id === tid && c.role === role && !c.channel);
    if (!mine.length) return;
    const nonEmpty = mine.filter((c) => c.count > 0).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    const target = nonEmpty ?? mine[0];
    if (target) openConv(target);
  }, [convsReady, ticket?.id, convs, role]); // eslint-disable-line react-hooks/exhaustive-deps
  const deleteConv = async (c: Conv) => { if (!(await uiConfirm(`删除会话 ${c.id}${c.seq > 1 ? ` #${c.seq}` : ""}？（移入回收站，可在会话面板底部「回收站」恢复）`, { danger: true }))) return; try { const r = await fetch(base + "/conversations", { method: "DELETE", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ id: c.id, role: c.role, seq: c.seq }) }); const d = await r.json(); if (!r.ok && r.status !== 404) throw new Error(d.error ?? "删除失败"); if (ticket?.id === c.id && role === c.role && curSeq === c.seq) { const rest = convs.filter((x) => x.id === c.id && x.role === role && x.seq !== c.seq && !x.channel); const next = rest.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]; if (next) openConv(next); else { setHistory([]); setCurSeq(0); } } await refreshConvs(); await refreshTrash(); } catch (e: any) { onError(e.message); } };
  const deleteConvGroup = async (label: string, items: Conv[]) => { if (!(await uiConfirm(`删除分组「${label}」下全部 ${items.length} 个会话？（移入回收站，可恢复）`, { danger: true }))) return; let ok = 0; for (const c of items) { try { const r = await fetch(base + "/conversations", { method: "DELETE", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ id: c.id, role: c.role, seq: c.seq }) }); if (r.ok || r.status === 404) ok++; } catch {} } if (ticket && items.some((c) => c.id === ticket.id && c.role === role)) { setHistory([]); setCurSeq(0); } await refreshConvs(); await refreshTrash(); onError(`已删除 ${ok}/${items.length} 条`, "info"); };
  const [trash, setTrash] = useState<{ file: string; id: string; role: string; seq: number }[]>([]);
  const refreshTrash = () => api<{ file: string; id: string; role: string; seq: number }[]>("/trash").then(setTrash).catch((e: any) => onError(e.message));
  useEffect(() => { refreshTrash(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const purgeConv = async (f: string) => { if (!(await uiConfirm("从回收站彻底删除？（不可恢复）", { danger: true }))) return; try { await fetch(base + "/trash", { method: "DELETE", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ file: f }) }); await refreshTrash(); } catch (e: any) { onError(e.message); } };
  const restoreConv = async (f: string) => { try { const r = await api<{ id: string; role: string; seq: number }>("/trash/restore", { file: f }); await refreshConvs(); await refreshTrash(); await openConv({ id: r.id, role: r.role, seq: r.seq, count: 0, updatedAt: "", preview: "" }); } catch (e: any) { onError(e.message); } };
  const newConversation = async () => {
    // v10 通用对话零摩擦：未选工单 / 已在全局 → 直接开新话题线，不弹两层框；角色沿用当前
    if (!ticket?.id || ticket.id === "__global__") {
      const roleId = role || localStorage.getItem("pi:chatRole") || "pi";
      try {
        const r = await api<{ seq: number }>("/conversations/new", { id: "__global__", role: roleId });
        refreshConvs();
        await openConv({ id: "__global__", role: roleId, seq: r.seq, count: 0, updatedAt: new Date().toISOString(), preview: "新对话" });
      } catch (e: any) { onError(e.message); }
      return;
    }
    const opts = [
      { value: "__global__", label: "全局对话（不关联工单）" },
      ...Object.values(stateTickets).filter((t) => !t.id.startsWith("sched:") && !t.archived && t.id !== "__global__" && (t.project ?? project) === project).map((t) => ({ value: t.id, label: `${t.alias ?? t.id} · ${STAGE_NAME[t.stage]}` })),
    ];
    const v = await uiPick("新对话关联到哪个分组？", opts);
    if (v === null) return;
    const roleId = await uiPick("用哪个角色？", Object.entries(roles).map(([k, r]) => ({ value: k, label: r.displayName })));
    if (roleId === null) return;
    if (v !== "__global__") { try { await api("/pin", { id: v, project }); await onRefresh(); } catch (e: any) { return onError(e.message); } }
    try { const r = await api<{ seq: number }>("/conversations/new", { id: v, role: roleId }); refreshConvs(); await openConv({ id: v, role: roleId, seq: r.seq, count: 0, updatedAt: new Date().toISOString(), preview: "新对话" }); } catch (e: any) { onError(e.message); }
  };
  // 角色下拉：同票换角色 → 打开该角色最新非空线；没有就留空，不靠 auto-jump（会用旧 curSeq 误判“已停在这条线”）
  const switchRole = (r: string) => {
    setRole(r);
    if (!ticket?.id || r === role) return;
    openedTicket.current = ticket.id;
    const mine = convs.filter((c) => c.id === ticket.id && c.role === r && !c.channel);
    const nonEmpty = mine.filter((c) => c.count > 0).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    const target = nonEmpty ?? mine[0];
    if (target) openConv(target);
  };
  const renameConversation = async (c: Conv) => { const title = await uiPrompt("会话标题", c.title ?? `${c.id}${c.seq > 1 ? ` #${c.seq}` : ""}`); if (!title?.trim()) return; try { await api("/conversations/rename", { id: c.id, role: c.role, seq: c.seq, title }); refreshConvs(); } catch (e: any) { onError(e.message); } };
  const stop = async () => { if (!ticket) return; try { await api("/stop", { id: ticket.id, role, seq: curSeq || undefined }); setBusy(false); } catch (e: any) { onError(e.message); } };
  const pinnedKey = (c: Conv) => `pi:pinned:${c.id}:${c.role}:${c.seq}`;
  const isPinned = (c: Conv) => localStorage.getItem(pinnedKey(c)) === "1";
  const togglePin = (c: Conv) => { const k = pinnedKey(c); localStorage.setItem(k, localStorage.getItem(k) === "1" ? "0" : "1"); refreshConvs(); };
  const shownConvs = convs.filter((c) => {
    const t = stateTickets[c.id];
    if (t?.archived) return false;
    // v11：对话跟具体对话走——不再按当前项目过滤（kernel 侧 cwd 钉在工单自己的 project/worktree，切工作区不影响）
    const q = query.trim().toLowerCase();
    return q ? `${c.title ?? ""} ${c.id} ${c.role} ${c.preview}`.toLowerCase().includes(q) : true;
  });
  const convGroups = useMemo(() => {
    const g = new Map<string, { label: string; items: Conv[] }>();
    // 频道会话只在「会话」页分组展示，对话页不出现
    for (const c of shownConvs.filter((x) => !x.channel)) {
      const pj = stateTickets[c.id]?.project;
      const base = c.id === "__global__" ? (aliasMap[c.id] ?? "全局对话") : (aliasMap[c.id] ?? c.id);
      // 跨项目会话在分组名上带项目标记，一眼识别归属
      const label = pj && pj !== project ? `${base} · ${pj}` : base;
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
  const [queuePaused, setQueuePaused] = useState(false);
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
  const [pluginSpeed, setPluginSpeed] = useState<number | null>(null); // PC-1：插件状态行里的 tokens/s（解析不到保持 null，胶囊隐藏）
  useEffect(() => { setPluginSpeed(null); }, [ticket?.id]); // 审查修正：切会话清零——上一会话的速度不串显到新会话（null=胶囊隐藏）
  const sendingRef = useRef(false);
  const setSseDown = useChatStore((s) => s.setSseDown); // 任务2：断连横幅已提升到 App 根组件全局渲染，Chat 只保留 setSseDown 上报
  // ponytail: 统一轮询——busy 3s / idle 10s；响应回来先对 viewKey，换线后的旧响应直接丢（串台根治）
  const mergePending = (msgs: { who: string; text: string }[]) => {
    const pu = pendingUserRef.current;
    if (!pu) return msgs;
    if (msgs.some((m) => m.who === "你" && m.text === pu.text)) { pendingUserRef.current = null; return msgs; }
    return [...msgs, { who: "你", text: pu.text } as any];
  };
  useEffect(() => {
    if (!ticket?.id) { setQueue([]); return; }
    let alive = true;
    const want = `${ticket.id}:${role}:${curSeq || 1}`;
    const base0 = `id=${encodeURIComponent(ticket.id)}&role=${role}${curSeq > 1 ? `&seq=${curSeq}` : ""}`;
    const tick = async () => {
      try {
        const d = await api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string; model?: string } }>(`/history?${base0}`);
        if (!alive || viewKey.current !== want) return; // 已换线：旧响应不覆盖新线
        setHistory(mergePending(d.msgs ?? []));
        if (d.streaming) { setBusy(true); setThinkBuf(stripPlanLiveShared(stripMemoryBlock(d.streaming.text))); if (d.streaming.model) setActiveModel(d.streaming.model); }
        else if (!sendingRef.current) setBusy(false);
        // 轮询不捞历史计划：新回合发消息后服务器 history 可能还是上一回合的 PLAN，捞回来会把旧卡拉到新消息前面
      } catch { }
      if (!alive || viewKey.current !== want) return;
      api<{ paused: boolean; queue: { id: string; text: string }[] }>(`/queue?${base0}`).then((d) => { setQueue(d.queue); setQueuePaused(d.paused); }).catch(() => {});
      if (busy) {
        api<{ tokens: number | null; contextWindow: number; percent: number | null; cachePercent?: number | null }>(`/context?${base0}`).then((u) => setCtxUsage((prev) => (u.tokens === 0 && prev?.tokens ? { ...u, tokens: prev.tokens } : u))).catch(() => {});
      }
    };
    tick();
    const iv = setInterval(tick, busy ? 3000 : 10000);
    return () => { alive = false; clearInterval(iv); };
  }, [ticket?.id, role, busy, curSeq]); // eslint-disable-line react-hooks/exhaustive-deps
  // v8-P4：SSE 订阅迁 useStream（连接仍在 lib/sse 单例）
  useStream({
    activeKey, turnStartRef, deltaBuf, sendingRef,
    setBusyMap, setBusy, setActiveModel, setLiveTool, setThinkBuf, setLiveText,
    setPlan, setAsk, setProcessLog, setHistory, setSseDown, setPluginSpeed, onError,
  });
  useEffect(() => {
    const pull = () => api<ModelGroup[]>("/models").then(setGroups).catch((e: any) => onError(e.message));
    pull();
    window.addEventListener("pi:refresh", pull);
    return () => window.removeEventListener("pi:refresh", pull);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!groups.length) return;
    if (modelPickedRef.current) return; // 显式选择优先，不补一次全局默认覆盖它
    api<{ defaultProvider: string; defaultModel: string; defaultThinkingLevel?: string }>("/settings").then((s) => {
      // localStorage 在响应回来时才读：等待期间用户改选的话，拿到的已经是新值（不再用过期闭包踩踏）
      const userPick = localStorage.getItem("pi:model");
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
  // 第二批任务2：发送失败草稿回填——toast「重发」按钮用 ref 拿到最新 send（闭包里的 message 已是回填后的原文）
  const sendRef = useRef<() => void>(() => {});
  const send = async () => {
    if (!ticket || (!message.trim() && !imgPreview)) return;
    const q = message, qImg = imgPreview, dKey = draftKey.current;
    const restoreDraft = () => { // 失败回填：原文/图片/草稿全部恢复，不再让长 prompt 一次失败即丢失
      setMessage(q);
      if (qImg) setImgPreview(qImg);
      if (dKey) localStorage.setItem(`pi:draft:${dKey}`, q);
    };
    setMessage(""); setImgPreview(""); if (dKey) localStorage.removeItem(`pi:draft:${dKey}`); setBusy(true);
    if (q.trim() === "/clear" || q.trim() === "/clear --history") {
      try {
        const r = await api<{ cleared: boolean; seq: number }>("/prompt", { id: ticket.id, role, message: q, seq: curSeq || undefined });
        if (r.cleared) { setHistory([]); setCurSeq(r.seq); setThinkBuf(""); localStorage.setItem("pi:lastConvClear", `${ticket.id}:${role}`); }
      } catch (e: any) { restoreDraft(); onError(`发送失败：${e.message}。原文已恢复到输入框`, "error", { label: "重发", run: () => sendRef.current?.() }); }
      setBusy(false); refreshConvs();
      return;
    }
    setHistory((h) => [...h, { who: "你", text: q, image: qImg || undefined }]);
    setPlan(null); // 新回合不复用上一张计划卡：旧计划留在原地，新 PLAN 由本回合 SSE 重新上卡
    try {
      sendingRef.current = true;
      const r = await api<{ reply: string; queued?: boolean; queue?: { id: string; text: string }[] }>("/prompt", { id: ticket.id, role, message: q, thinking, model: modelRef || undefined, image: qImg || undefined, seq: curSeq || undefined });
      if (r.queued && r.queue) setQueue(r.queue); // 入队即显队列卡，不等轮询
    } catch (e: any) {
      restoreDraft();
      onError(`发送失败：${e.message}。原文已恢复到输入框`, "error", { label: "重发", run: () => sendRef.current?.() });
      setBusy(false);
    }
    finally { sendingRef.current = false; refreshConvs(); if (ticket && !curSeq) { setCurSeq(1); viewKey.current = `${ticket.id}:${role}:1`; } }
  };
  sendRef.current = send; // 每次渲染同步：toast 重发时拿到带最新 message 闭包的 send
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
  const refreshCtx = () => { if (!ticket) return; api<{ tokens: number | null; contextWindow: number; percent: number | null; cachePercent?: number | null }>(`/context?id=${encodeURIComponent(ticket.id)}&role=${role}${curSeq > 1 ? `&seq=${curSeq}` : ""}`).then((u) => setCtxUsage((prev) => (u.tokens === 0 && prev?.tokens ? { ...u, tokens: prev.tokens } : u))).catch((e: any) => onError(e.message)); };
  // U3 TokenCapsules：点占用胶囊编辑模型上下文长度（原 activeModel pill 内联逻辑提取，行为不变）
  const editCtxWindow = async () => {
    if (!curModel || !activeModel) return;
    const prov = activeModel.split("/")[0];
    const v = await uiPrompt(`修改 ${activeModel} 上下文长度（tokens）`, String(curModel.contextWindow ?? ""));
    if (v === null) return;
    try {
      const pv = await api<import("../ui").Provider[]>("/providers");
      const p = pv.find((x) => x.name === prov);
      if (!p) throw new Error(`内置供应商 ${prov} 的上下文由 pi 注册表定义，请在供应商页自定义`);
      await api("/providers", { name: prov, baseUrl: p.baseUrl, api: p.api, models: p.models.map((x) => x.id === curModel.id ? { ...x, contextWindow: Number(v) || undefined } : x) });
    } catch (e: any) { onError(e.message); }
  };
  const onSteer = (text: string, msgId: string) => { if (!ticket) return; api("/prompt", { id: ticket.id, role, message: text, steer: true, msgId }).then(() => setQueue((q) => q.filter((x) => x.id !== msgId))).catch((e: any) => onError(e.message)); };
  const onQueueMove = (i: number, msgId: string) => { if (!ticket) return; api("/queue/move", { id: ticket.id, role, msgId }).then(() => setQueue((q) => { const n = [...q]; const [m] = n.splice(i, 1); n.unshift(m); return n; })).catch((e: any) => onError(e.message)); };
  const onQueueRemove = (msgId: string) => { if (!ticket) return; fetch(base + "/queue", { method: "DELETE", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ id: ticket.id, role, msgId }) }).then(() => setQueue((q) => q.filter((x) => x.id !== msgId))).catch((e: any) => onError(e.message)); };
  const onQueueRun = (msgId: string) => { if (!ticket) return; api("/queue/run", { id: ticket.id, role, msgId }).then(() => setBusy(true)).catch((e: any) => onError(e.message)); };
  const onQueueClear = () => { if (!ticket) return; api("/queue/clear", { id: ticket.id, role }).then(() => setQueue([])).catch((e: any) => onError(e.message)); };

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
        <TokenCapsules usage={ctxUsage} speed={pluginSpeed} onEdit={editCtxWindow}/>
        <small className="wt-link" onClick={renameWorktree} title="点击设置工作区">{ticket ? (ticket.worktree ?? "⚠ 未钉 worktree，点击设置") : "从左侧选择历史，或先去工作流选择工单"}</small>
        <button className="ws-add" title="导出当前会话为 Markdown 文件" onClick={() => exportChatMd(aliasMap[ticket?.id ?? ""] ?? ticket?.id ?? "会话", history)}>导出 md</button>
      </div>
      <MessageList
        history={history} stageArts={stageArts} artExpanded={artExpanded} setArtExpanded={setArtExpanded}
        ticket={ticket} plan={plan} busy={busy} liveText={liveText} thinkBuf={thinkBuf} liveTool={liveTool}
        turnStartRef={turnStartRef} processLog={processLog} msgsRef={msgsRef} setAtBottom={setAtBottom}
        queue={queue} setQueue={setQueue} queuePaused={queuePaused} role={role} onError={onError}
        onSteer={onSteer} onQueueMove={onQueueMove} onQueueRemove={onQueueRemove}
        onQueueRun={onQueueRun} onQueueClear={onQueueClear}
      />
      {!atBottom && <button className="scroll-bottom-btn" title="滚动到底部" onClick={() => scrollToBottom()}>↓</button>}
      <Composer
        message={message} setMessage={setMessage} send={send} busy={busy} ticket={ticket}
        imgPreview={imgPreview} setImgPreview={setImgPreview} curModel={curModel}
        activeModel={activeModel} modelRef={modelRef} setModelRef={pickModelRef}
        thinking={thinking} setThinking={setThinking} groups={groups} role={role} curSeq={curSeq}
        onError={onError} stop={stop}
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
    <aside className="role-panel">
      <h3>执行角色</h3><select value={role} onChange={(e) => switchRole(e.target.value)}>{(() => {
      // v10：全局对话只显示通用角色（general:true）；没配就回退全量，行为不变
      const entries = Object.entries(roles);
      const shown = ticket?.id === "__global__" && entries.some(([, r]) => r.general) ? entries.filter(([, r]) => r.general) : entries;
      return shown.map(([k, v]) => <option value={k} key={k}>{v.displayName}</option>);
    })()}</select>{cfg && <><label>边界</label><div className="chips">{cfg.tools.map((t) => { const nm = typeof t === "string" ? t : t.name; const ask2 = typeof t === "object" && t.ask; return <code key={nm}>{nm}{ask2 ? " ?" : ""}</code>; })}</div><label>工作目录</label><p className="path">{cfg.cwd}</p><label>模式</label><p>{cfg.readOnly ? "只读" : "可写（受阶段门控）"}</p></>}</aside>
  </section>;
}
