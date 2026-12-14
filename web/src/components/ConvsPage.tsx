// ConvsPage.tsx — v11 独立会话页：c-* 会话域 UI（工单层零依赖；复用 MessageList/Composer/useStream/SSE 单例）
import { useEffect, useMemo, useRef, useState } from "react";
import { api, base, authHeaders } from "../api";
import { uiConfirm, uiPick, uiPrompt } from "../ui";
import type { ModelGroup, Role } from "../ui";
import type { PlanStep } from "./PlanCard";
import { planFromHistoryStream } from "./PlanCard";
import { MessageList } from "./chat/MessageList";
import { Composer } from "./chat/Composer";
import { useStream } from "./chat/useStream";
import { relativeAge } from "../lib";
import { exportChatMd } from "./chat/export-md";
import { TokenCapsules } from "./chat/TokenCapsules";
import { dispatchSwitchRole, dispatchCandidateList, dispatchToTicketText, dispatchAnswerNote, type DispatchInfo } from "./dispatch-ui"; // G-R1 路由三态的前端纯逻辑

type ConvRow = { id: string; role: string; title?: string; project?: string; pinned?: boolean; channel?: string; count: number; updatedAt: string };
type Cur = { id: string; role: string; seq: number };

const LAST_CONV = "pi:lastConvC";

export function ConvsPage({ onError }: { onError: (m: string, level?: any) => void }) {
  const [convs, setConvs] = useState<ConvRow[]>([]);
  const [query, setQuery] = useState("");
  const [cur, setCur] = useState<Cur | null>(null);
  const [roles, setRoles] = useState<Record<string, Role>>({});
  const [history, setHistory] = useState<{ who: string; text: string; image?: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [liveText, setLiveText] = useState("");
  const [thinkBuf, setThinkBuf] = useState("");
  const [liveTool, setLiveTool] = useState("");
  const [plan, setPlan] = useState<{ title: string; steps: PlanStep[] } | null>(null);
  const [ask, setAsk] = useState<{ id: string; question: string; options: string[]; detail?: string; expiresAt?: number; expired?: boolean } | null>(null);
  const [askText, setAskText] = useState("");
  const [, setAskTick] = useState(0);
  const [queue, setQueue] = useState<{ id: string; text: string }[]>([]);
  const [queuePaused, setQueuePaused] = useState(false);
  const [processLog, setProcessLog] = useState<{ type: string; text: string; ts: number }[]>([]);
  // PC-1：插件状态行里的 tokens/s（会话页与工单对话页同源，解析不到保持 null → 不渲染胶囊）
  const [pluginSpeed, setPluginSpeed] = useState<number | null>(null);
  const [message, setMessage] = useState("");
  const [busyMap, setBusyMap] = useState<Record<string, boolean>>({});
  const [groups, setGroups] = useState<ModelGroup[]>([]);
  const [modelRef, setModelRef] = useState("");
  const [activeModel, setActiveModel] = useState("");
  const [thinking, setThinking] = useState("high");
  const [ctxUsage, setCtxUsage] = useState<{ tokens: number | null; contextWindow: number; percent: number | null } | null>(null);
  const [imgPreview, setImgPreview] = useState("");
  const [wsCurrent, setWsCurrent] = useState("");
  const [wsProjects, setWsProjects] = useState<string[]>([]);
  const [newProject, setNewProject] = useState(""); // 下一个新会话的项目（空=跟随工作区）
  const [sseDown] = useState(false);
  const msgsRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const activeKey = useRef(""); const turnStartRef = useRef(Date.now()); const deltaBuf = useRef(""); const sendingRef = useRef(false);
  const curRef = useRef<Cur | null>(null); curRef.current = cur;

  useEffect(() => { api<Record<string, any>>("/roles").then(setRoles).catch(() => {}); }, []);
  useEffect(() => { api<{ current: string; list: { name: string; kind: string }[] }>("/workspaces").then((w) => { setWsCurrent(w.current); setWsProjects(w.list.filter((x) => x.kind === "project").map((x) => x.name)); }).catch(() => {}); }, []);
  const refreshConvs = () => api<ConvRow[]>("/convs").then(setConvs).catch((e: any) => onError(e.message));
  useEffect(() => {
    refreshConvs();
    api<ModelGroup[]>("/models").then(setGroups).catch((e: any) => onError(e.message));
    // 显式意图优先：深链 ?open= → 上次会话（localStorage）
    const qOpen = (() => { const q = new URLSearchParams(location.hash.split("?")[1] ?? "").get("open"); return q ? decodeURIComponent(q) : null; })();
    const last = qOpen ?? localStorage.getItem(LAST_CONV);
    if (last) { const [id, role] = last.split(":"); if (id && role) openConv(id, role); }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (atBottom && history.length) msgsRef.current?.scrollTo({ top: msgsRef.current.scrollHeight }); }, [history.length, atBottom]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!ask || ask.expired || !ask.expiresAt) return; const iv = setInterval(() => setAskTick((n) => n + 1), 1000); return () => clearInterval(iv); }, [ask?.id, ask?.expired, ask?.expiresAt]);

  // 默认角色链（对齐 Wa pickDefaultAgent）：当前会话角色 → lastRole → 第一个 general 角色 → pi
  const defaultRole = () => {
    if (curRef.current?.role && roles[curRef.current.role]) return curRef.current.role;
    const saved = localStorage.getItem("pi:chatRole");
    const entries = Object.entries(roles);
    const general = entries.find(([, r]) => r.general);
    return (saved && roles[saved] ? saved : general?.[0]) ?? "pi";
  };

  const loadHistory = async (id: string, role: string) => {
    try {
      const h = await api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string } }>(`/history?id=${encodeURIComponent(id)}&role=${role}`);
      setHistory(h.msgs ?? []);
      if (h.streaming) { setBusy(true); setThinkBuf(h.streaming.text ?? ""); }
      const restored = planFromHistoryStream(h.msgs ?? [], h.streaming?.text);
      setPlan(restored);
    } catch (e: any) { onError(e.message); }
  };

  const openConv = async (id: string, role: string) => {
    roleNow.current = role; // newRole 初始化 effect 以此为准（防覆盖深链/列表打开的角色）
    setNewRole(role);
    setBusy(false); setLiveText(""); setLiveTool(""); setThinkBuf(""); deltaBuf.current = ""; setQueue([]); setImgPreview("");
    setPluginSpeed(null); // 切会话清零：上一会话的速度不串显到新会话（同工单对话页）
    setCur({ id, role, seq: 1 });
    localStorage.setItem(LAST_CONV, `${id}:${role}`);
    activeKey.current = `${id}:${role}`;
    const row = convs.find((c) => c.id === id);
    if (row) localStorage.setItem(`pi:seenC:${id}`, row.updatedAt); // 未读锚点（与对话页 pi:seen 同语义）
    await loadHistory(id, role);
    refreshConvs();
  };

  // v11：新会话角色——显式下拉（默认按角色链算），选中后新会话用它并沉淀 lastRole
  const roleNow = useRef("");
  const [newRole, setNewRole] = useState("");
  useEffect(() => {
    if (!Object.keys(roles).length || newRole || roleNow.current) return;
    const saved = localStorage.getItem("pi:convRole");
    const entries = Object.entries(roles);
    const general = entries.find(([, r]) => r.general);
    const savedRole = saved && roles[saved] ? saved : general?.[0];
    setNewRole(savedRole ?? "pi");
  }, [roles, newRole]); // eslint-disable-line react-hooks/exhaustive-deps
  const newConv = async () => {
    try {
      const role = newRole || defaultRole();
      localStorage.setItem("pi:chatRole", role); // lastRole 沉淀
      localStorage.setItem("pi:convRole", role);
      // 创建时钉 project：cwd 从此跟会话走，不随工作区切换漂移
      // 项目：右侧下拉选中值（空 = 不选，跟随工作区）
      const c = await api<{ id: string; role: string }>("/convs", { role, project: newProject || undefined });
      await openConv(c.id, c.role);
      setNewRole(c.role);
    } catch (e: any) { onError(e.message); }
  };

  const togglePin = async (c: ConvRow) => {
    try { await fetch(base + "/convs", { method: "PATCH", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ id: c.id, pinned: !c.pinned }) }); } catch (e: any) { return onError(e.message); }
    refreshConvs();
  };
  const renameConv = async (c: ConvRow) => {
    const title = await uiPrompt("会话标题", c.title ?? "");
    if (!title?.trim()) return;
    try { await fetch(base + "/convs", { method: "PATCH", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ id: c.id, title }) }); } catch (e: any) { return onError(e.message); }
    refreshConvs();
  };
  const deleteConv = async (c: ConvRow) => {
    if (!(await uiConfirm(`删除会话「${c.title ?? c.id}」？（移入回收站，可恢复）`, { danger: true }))) return;
    try { await fetch(base + "/convs", { method: "DELETE", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ id: c.id }) }); } catch (e: any) { return onError(e.message); }
    if (cur?.id === c.id) { setCur(null); setHistory([]); setPlan(null); localStorage.removeItem(LAST_CONV); }
    refreshConvs();
  };

  // 模型选择链（对齐对话页）：会话偏好 → 全局上次选择 → 角色默认 → kernel 默认 → 列表首个；解析带思考档的 "prov/model:level"
  const parseModelRef = (v: string): { id: string; level: string; prov?: string } => {
    const slash = v.indexOf("/");
    const prov = slash > 0 ? v.slice(0, slash) : undefined;
    const rest = slash > 0 ? v.slice(slash + 1) : v;
    const [id, level = "high"] = rest.split(":");
    return { id, level, prov };
  };
  // 解析代数：effect 每次重跑自增，显式选择也自增；/settings 迟到响应按发起时代数对账，过期即弃（切线竞速乱跳的根因）
  const resolveGen = useRef(0);
  const applyResolvedModel = (provHint: string | undefined, wantedId: string, wantedLevel: string) => {
    const all = groups.flatMap((g) => g.models.map((m) => ({ ...m, provider: g.provider })));
    const hit = all.find((m) => m.id === wantedId && (!provHint || m.provider === provHint))
      ?? all.find((m) => m.id === wantedId)
      ?? all[0];
    if (!hit) return;
    setModelRef(`${hit.provider}/${hit.id}`);
    setThinking(hit.levels.includes(wantedLevel) ? wantedLevel : hit.levels.includes("high") ? "high" : hit.levels[hit.levels.length - 1]);
  };
  useEffect(() => {
    if (!groups.length) return;
    const my = ++resolveGen.current;
    // 链上有值就同步解析（不发 /settings）：切线/切角色当帧生效，没有异步窗口可被旧响应踩
    const saved = cur ? localStorage.getItem(`pi:convpref:${cur.id}:${cur.role}`) : null;
    const globalLast = localStorage.getItem("pi:model");
    const roleModel = roles[cur?.role ?? newRole]?.model;
    const src = saved ?? globalLast ?? roleModel;
    if (src) {
      const p = parseModelRef(src);
      applyResolvedModel(p.prov, p.id, p.level);
      return;
    }
    // 全链为空才兜底问 kernel 默认；响应回来先对代数——期间有过更新解析（切线/显式选择）就把迟到响应丢弃
    api<{ defaultProvider: string; defaultModel: string; defaultThinkingLevel?: string }>("/settings").then((s) => {
      if (my !== resolveGen.current) return;
      applyResolvedModel(s.defaultProvider, s.defaultModel ?? "", s.defaultThinkingLevel || "high");
    }).catch(() => {});
  }, [groups, cur?.id, cur?.role, newRole]); // eslint-disable-line react-hooks/exhaustive-deps
  // 偏好只在用户显式改动时写入（挂载/切线的 setModelRef 不写，防旧值污染新会话）；写入即持久化，后续同步解析只会落到刚写的值
  const handleSetModel = (v: string) => {
    resolveGen.current++; // 作废 in-flight 的 /settings 迟到响应
    setModelRef(v);
    localStorage.setItem("pi:model", v);
    if (cur) localStorage.setItem(`pi:convpref:${cur.id}:${cur.role}`, `${v}:${thinking}`);
  };
  const handleSetThinking = (v: string) => {
    setThinking(v);
    if (cur && modelRef) localStorage.setItem(`pi:convpref:${cur.id}:${cur.role}`, `${modelRef}:${v}`);
  };

  // 统一轮询：busy 3s / idle 10s（换线丢旧响应）
  const viewKey = cur ? `${cur.id}:${cur.role}:${cur.seq}` : "";
  useEffect(() => {
    if (!cur) return;
    let alive = true;
    const want = `${cur.id}:${cur.role}:${cur.seq}`;
    const base0 = `id=${encodeURIComponent(cur.id)}&role=${cur.role}`;
    const tick = async () => {
      try {
        const d = await api<{ msgs: { who: string; text: string }[]; streaming?: { busy: boolean; text: string } }>(`/history?${base0}`);
        if (!alive || viewKey !== want) return;
        setHistory(d.msgs ?? []);
        if (d.streaming) setBusy(true); else if (!sendingRef.current) setBusy(false);
        // 轮询不捞历史计划：避免旧回合 PLAN 被拖到新消息前面
      } catch { }
      if (!alive || viewKey !== want) return;
      api<{ paused: boolean; queue: { id: string; text: string }[] }>(`/queue?${base0}`).then((d) => { setQueue(d.queue); setQueuePaused(d.paused); }).catch(() => {});
    };
    tick();
    const iv = setInterval(tick, busy ? 3000 : 10000);
    return () => { alive = false; clearInterval(iv); };
  }, [cur?.id, cur?.role, busy]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!cur) return;
    api<{ tokens: number | null; contextWindow: number; percent: number | null; cachePercent?: number | null }>(`/context?id=${encodeURIComponent(cur.id)}&role=${cur.role}`).then(setCtxUsage).catch(() => {});
  }, [cur?.id, cur?.role, history.length]); // eslint-disable-line react-hooks/exhaustive-deps

  useStream({
    activeKey, turnStartRef, deltaBuf, sendingRef,
    setBusyMap, setBusy, setActiveModel, setLiveTool, setThinkBuf, setLiveText,
    setPlan, setAsk, setProcessLog, setHistory, setSseDown: () => {}, onError, setPluginSpeed,
  });

  // G-R1 路由三态落地（对话页）：
  //   answer    → 已由路由到的只读角色跑完本轮（只切视图线，角色标注在标题栏：roles[cur.role].displayName）；
  //   to-ticket → 写操作类诉求不直答：确认后建票，本条消息作初始上下文进流水线（不新增写 API，走既有 /pin + /prompt）；
  //   ask       → 弹窗单选角色（一切人工选择点统一弹窗），选定后带 dispatch:false 重发（不再二次分类）。
  const applyDispatch = async (d: DispatchInfo, q: string, img: string) => {
    if (!cur) return;
    const label = (r: string) => roles[r]?.displayName ?? r;
    const switchLine = (role: string) => {
      if (role === cur.role) return; // 同线不折腾：不丢本地回显、不重拉历史
      setCur({ ...cur, role });
      localStorage.setItem(LAST_CONV, `${cur.id}:${role}`);
      activeKey.current = `${cur.id}:${role}`; // 直播帧按 id:role 过滤——换线必须先换 key，否则答案画不进本视图
      setHistory([]);
      loadHistory(cur.id, role);
    };
    if (d.action === "answer") {
      onError(dispatchAnswerNote(d, label), "info"); // 角色标注：谁在答、为什么
      const role = dispatchSwitchRole(d, cur.role);
      if (role) switchLine(role);
      return;
    }
    setBusy(false); // 这两种都没有角色回合在跑：清掉发送时点亮的 busy
    if (d.action === "to-ticket") {
      const ok = await uiConfirm(dispatchToTicketText(d, label));
      if (!ok) return;
      const tid = ((await uiPrompt("工单号（云效子项号）；建票后可在看板继续 pin worktree / 推进阶段")) ?? "").trim();
      if (!tid) return;
      try {
        const project = convs.find((c) => c.id === cur.id)?.project;
        await api("/pin", { id: tid, ...(project ? { project } : {}) });
        await api("/prompt", { id: tid, message: q }); // 初始上下文 = 用户消息；角色按 picked 阶段默认解析（写角色受阶段门控，不在此直召）
        onError(`已建工单 ${tid}，这条消息已作为初始上下文送进流水线`, "info");
      } catch (e: any) { onError(e.message); }
      return;
    }
    const pick = await uiPick(`路由不确定：${d.reason ?? "看不出这条消息该由谁处理"}\n\n交给哪个角色？`, dispatchCandidateList(d, roles));
    if (!pick) return;
    switchLine(pick);
    setBusy(true);
    turnStartRef.current = Date.now();
    try {
      await api("/prompt", { id: cur.id, role: pick, message: q, thinking, model: modelRef || undefined, image: img || undefined, dispatch: false });
    } catch (e: any) { onError(e.message); setBusy(false); }
  };
  const send = async () => {
    if (!cur || (!message.trim() && !imgPreview)) return;
    const q = message;
    const img = imgPreview; // 弹窗后重发（ask 选角色）要用原图：state 已清空，这里取闭包值
    setMessage(""); setImgPreview(""); setBusy(true);
    setHistory((h) => [...h, { who: "你", text: q, image: imgPreview || undefined }]);
    setPlan(null); // 新回合不复用上一张计划卡
    try {
      sendingRef.current = true;
      turnStartRef.current = Date.now();
      const r = await api<{ reply?: string; cleared?: boolean; seq?: number; queued?: boolean; queue?: { id: string; text: string }[]; dispatch?: DispatchInfo }>("/prompt", { id: cur.id, role: cur.role, message: q, thinking, model: modelRef || undefined, image: imgPreview || undefined });
      if (r.cleared) { setHistory([]); setCur({ ...cur, seq: r.seq ?? cur.seq + 1 }); setPlan(null); }
      if (r.queued && r.queue) setQueue(r.queue); // 入队即显队列卡，不等轮询
      if (r.dispatch) await applyDispatch(r.dispatch, q, img);
    } catch (e: any) { onError(e.message); setBusy(false); }
    finally { sendingRef.current = false; refreshConvs(); }
  };
  const stop = async () => { if (!cur) return; try { await api("/stop", { id: cur.id, role: cur.role }); setBusy(false); } catch (e: any) { onError(e.message); } };
  const onSteer = (text: string, msgId: string) => { if (!cur) return; api("/prompt", { id: cur.id, role: cur.role, message: text, steer: true, msgId }).then(() => setQueue((q) => q.filter((x) => x.id !== msgId))).catch((e: any) => onError(e.message)); };
  const onQueueMove = (i: number, msgId: string) => { if (!cur) return; api("/queue/move", { id: cur.id, role: cur.role, msgId }).then(() => setQueue((q) => { const n = [...q]; const [m] = n.splice(i, 1); n.unshift(m); return n; })).catch((e: any) => onError(e.message)); };
  const onQueueRemove = (msgId: string) => { if (!cur) return; fetch(base + "/queue", { method: "DELETE", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ id: cur.id, role: cur.role, msgId }) }).then(() => setQueue((q) => q.filter((x) => x.id !== msgId))).catch((e: any) => onError(e.message)); };
  const onQueueRun = (msgId: string) => { if (!cur) return; api("/queue/run", { id: cur.id, role: cur.role, msgId }).then(() => setBusy(true)).catch((e: any) => onError(e.message)); };
  const onQueueClear = () => { if (!cur) return; api("/queue/clear", { id: cur.id, role: cur.role }).then(() => setQueue([])).catch((e: any) => onError(e.message)); };

  const curModel = groups.flatMap((g) => g.models.map((m) => ({ ...m, provider: g.provider }))).find((m) => `${m.provider}/${m.id}` === modelRef);
  // 角色面板：有会话显示当前会话角色；没开会话显示下拉选中角色（选了就能看到边界/模式）
  const cfg = roles[(cur?.role) ?? newRole] ?? (cur ? undefined : roles[newRole]);
  const ticketish = cur ? ({ id: cur.id, stage: "picked", updatedAt: "" } as any) : undefined;
  const curRow = convs.find((c) => c.id === cur?.id);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? convs.filter((c) => `${c.title ?? ""} ${c.id} ${c.channel ?? ""}`.toLowerCase().includes(q)) : convs;
  }, [convs, query]);
  // 频道会话（convs.json channel 字段）按频道名分组；普通会话沿用「会话」组
  const channelGroups = useMemo(() => {
    const m = new Map<string, ConvRow[]>();
    for (const c of shown) if (c.channel) { const a = m.get(c.channel) ?? []; a.push(c); m.set(c.channel, a); }
    return [...m.entries()];
  }, [shown]);
  const normalConvs = useMemo(() => shown.filter((c) => !c.channel), [shown]);
  // 单条会话行（频道组与会话组共用）
  const convItem = (c: ConvRow) => {
    const active = cur?.id === c.id;
    const busyNow = busyMap[`${c.id}:${c.role}`] || busyMap[`${c.id}:${c.role}#${cur?.seq}`];
    const seen = localStorage.getItem(`pi:seenC:${c.id}`);
    const isNew = (!seen || c.updatedAt > seen) && c.count > 0;
    return <div className="conv-row" key={c.id}>
      {isNew && <u className="new-dot" title="有新回复"/>}
      {busyNow && <u className="busy-dot" title="生成中"/>}
      <button className={active ? "conv-item active" : "conv-item"} onClick={() => openConv(c.id, c.role)}
        onDoubleClick={() => renameConv(c)}
        title={`${c.channel ? `#${c.channel} · ` : ""}${c.title ?? c.id}（双击重命名）`}>
        <span className="conv-copy"><strong>{c.title ?? c.id}</strong>{c.count > 0 && <em className="conv-age"> · {c.count} 条</em>}</span>
        <em className="conv-age">{relativeAge(c.updatedAt)}</em>
      </button>
      <button className="conv-pin" aria-label={`置顶 ${c.id}`} onClick={() => togglePin(c)}>{c.pinned ? "★" : "☆"}</button>
      <button className="conv-delete" aria-label={`删除 ${c.id}`} onClick={() => deleteConv(c)}>×</button>
    </div>;
  };

  // 执行角色下拉（对齐对话页 switchRole 语义）：反映当前会话角色；切换 =
  // 空会话原地换角色 / 有内容的会话开新线（该角色）；未开会话时预设下一个新会话的角色
  const handleRoleSelect = (r: string) => {
    setNewRole(r);
    localStorage.setItem("pi:convRole", r);
    localStorage.setItem("pi:chatRole", r);
    if (!cur) return;
    const row = convs.find((c) => c.id === cur.id);
    if (row && row.count === 0) {
      // 空会话：原地换角色（历史为空，换键无代价）
      fetch(base + "/convs", { method: "PATCH", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ id: cur.id, role: r }) }).then(() => {
        setCur({ ...cur, role: r });
        localStorage.setItem(LAST_CONV, `${cur.id}:${r}`);
        activeKey.current = `${cur.id}:${r}`;
        loadHistory(cur.id, r);
        refreshConvs();
      }).catch((e: any) => onError(e.message));
      return;
    }
    // 有内容：切到该角色 = 开新线（对齐对话页 switchRole）
    api<{ id: string; role: string }>("/convs", { role: r, project: row?.project }).then((c) => openConv(c.id, c.role)).catch((e: any) => onError(e.message));
  };

  return <section className="page chat-layout">
    <aside className="conv-panel" style={{ width: "var(--convwc-w, 260px)" }}>
      <div className="conv-head">
        <button className="primary" onClick={newConv}>+ 新会话</button>
        <input aria-label="搜索会话" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索会话…" />
      </div>
      <div className="conv-list">
        {channelGroups.map(([ch, items]) => <details className="conv-group" key={ch} open>
          <summary className="conv-group-head"><span className="conv-folder" aria-hidden="true"/><strong>#{ch} · {items.length}</strong><em>{items.some((c) => busyMap[`${c.id}:${c.role}`]) ? "运行中" : relativeAge(items[0]?.updatedAt)}</em></summary>
          <div className="conv-group-items">
            {items.map(convItem)}
          </div>
        </details>)}
        <details className="conv-group" open>
          <summary className="conv-group-head"><span className="conv-folder" aria-hidden="true"/><strong>会话 · {normalConvs.length}</strong><em>{normalConvs.some((c) => busyMap[`${c.id}:${c.role}`]) ? "运行中" : relativeAge(normalConvs[0]?.updatedAt)}</em></summary>
          <div className="conv-group-items">
            {normalConvs.map(convItem)}
            {!shown.length && <p className="empty" style={{ padding: 12 }}>{convs.length ? "无匹配会话" : "还没有会话，点上方「+ 新会话」"}</p>}
          </div>
        </details>
      </div>
      <div className="conv-resizer" onPointerDown={(e) => {
        const panel = document.querySelector(".conv-panel") as HTMLElement;
        const startX = e.clientX; const startW = panel.getBoundingClientRect().width;
        const move = (ev: PointerEvent) => { const w = Math.min(560, Math.max(220, startW + ev.clientX - startX)); panel.style.setProperty("--convwc-w", `${w}px`); localStorage.setItem("pi:convwc-w", String(w)); };
        const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
        window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
      }}/>
    </aside>
    <div className="chat-main">
      {sseDown && <div className="sse-banner" role="status">⚠ 连接中断，正在重连 kernel…</div>}
      <div className="chat-meta">
        <code>{cur ? (curRow?.title ?? cur.id) : "未选择会话"}</code>
        {cur && (busyMap[`${cur.id}:${cur.role}`] || busyMap[`${cur.id}:${cur.role}#${cur.seq}`]) && <span className="pill warn" title="该会话正在生成">⟳ 执行中</span>}
        {cur && <span>{roles[cur.role]?.displayName ?? cur.role}</span>}
        {activeModel && <span>{activeModel}{curModel?.contextWindow ? ` · ${(curModel.contextWindow / 1000)}k ctx` : ""}</span>}
        <TokenCapsules usage={ctxUsage} speed={pluginSpeed}/>
        <button className="ws-add" title="导出当前会话为 Markdown 文件" onClick={() => exportChatMd(curRow?.title ?? cur?.id ?? "会话", history)}>导出 md</button>
        {!cur && <small className="wt-link">左侧选会话，或点「+ 新会话」开新话题</small>}
      </div>
      <MessageList
        history={history} stageArts={[]} artExpanded={{}} setArtExpanded={() => {}}
        ticket={ticketish} plan={plan} busy={busy} liveText={liveText} thinkBuf={thinkBuf} liveTool={liveTool}
        turnStartRef={turnStartRef} processLog={processLog} msgsRef={msgsRef} setAtBottom={setAtBottom}
        queue={queue} setQueue={setQueue} queuePaused={queuePaused} role={cur?.role ?? ""} onError={onError}
        onSteer={onSteer} onQueueMove={onQueueMove} onQueueRemove={onQueueRemove}
        onQueueRun={onQueueRun} onQueueClear={onQueueClear}
      />
      {!atBottom && <button className="scroll-bottom-btn" title="滚动到底部" onClick={() => msgsRef.current?.scrollTo({ top: msgsRef.current.scrollHeight, behavior: "smooth" })}>↓</button>}
      <Composer
        message={message} setMessage={setMessage} send={send} busy={busy} ticket={ticketish}
        imgPreview={imgPreview} setImgPreview={setImgPreview} curModel={curModel}
        activeModel={activeModel} modelRef={modelRef} setModelRef={handleSetModel}
        thinking={thinking} setThinking={handleSetThinking} groups={groups} role={cur?.role ?? ""} curSeq={cur?.seq ?? 0}
        onError={onError} stop={stop}
      />
      {ask && <div className={`gate-float ask-card${ask.expired ? " expired" : ""}`} style={{ bottom: 64 }}>
        <div className="gate-float-head"><span className="gate-dot" aria-hidden="true"/>Agent 请你确认{ask.expired && <em className="ask-expired-note">已超时，已按拒绝处理</em>}<button className="toast-x" aria-label="关闭" onClick={() => setAsk(null)}>×</button></div>
        <div className="gate-float-body" style={{ color: "var(--accent)", whiteSpace: "pre-wrap" }}>{ask.question}</div>
        {ask.detail && <pre className="ask-detail">{ask.detail}</pre>}
        {!ask.expired && ask.expiresAt && (() => { const remain = Math.max(0, Math.ceil(((ask.expiresAt as number) - Date.now()) / 1000)); const pct = Math.max(0, Math.min(100, Math.round((remain / 90) * 100))); return <div className="ask-countdown"><i style={{ width: pct + "%", background: "var(--accent)" }}/>剩 {remain}s 自动拒绝</div>; })()}
        {ask.options.length > 0 && <div className="ask-opts">{ask.options.map((o) => <button key={o} className="ask-opt" disabled={ask.expired} onClick={() => { api("/ask", { id: ask.id, answer: o }).then(() => setAsk(null)).catch((e: any) => onError(e.message)); }}>{o}</button>)}</div>}
        {!ask.expired && <div className="ask-input-row"><input value={askText} onChange={(e) => setAskText(e.target.value)} placeholder="自定义答案…" onKeyDown={(e) => { if (e.key === "Enter" && askText.trim()) { api("/ask", { id: ask.id, answer: askText.trim() }).then(() => { setAsk(null); setAskText(""); }).catch((err: any) => onError(err.message)); } }}/><button className="primary" disabled={!askText.trim()} onClick={() => { api("/ask", { id: ask.id, answer: askText.trim() }).then(() => { setAsk(null); setAskText(""); }).catch((err: any) => onError(err.message)); }}>发送</button></div>}
      </div>}
    </div>
    <aside className="role-panel">
      <label>项目（新会话默认；空 = 跟随工作区）</label>
      <select value={cur ? (curRow?.project ?? "") : newProject} onChange={(e) => {
        const v = e.target.value;
        setNewProject(v);
        if (cur) fetch(base + "/convs", { method: "PATCH", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ id: cur.id, project: v || null }) }).then(() => refreshConvs()).catch((e2: any) => onError(e2.message));
      }}>
        <option value="">默认（跟随当前工作区）</option>
        {wsProjects.map((p) => <option key={p} value={p}>{p}</option>)}
      </select>
      <h3>执行角色</h3>
      <select value={cur?.role ?? newRole} onChange={(e) => handleRoleSelect(e.target.value)} title="当前会话的角色；切换：空会话原地生效，有内容的会话开新线">
        {(() => {
          const entries = Object.entries(roles);
          const general = entries.filter(([, r]) => r.general);
          const rest = entries.filter(([, r]) => !r.general);
          const opts: any[] = [];
          if (general.length) opts.push({ key: "__g", label: "— 通用 —", disabled: true });
          general.forEach(([k, r]) => opts.push({ key: k, label: `${r.displayName ?? k} ★`, value: k }));
          if (rest.length) opts.push({ key: "__r", label: "— 工单 —", disabled: true });
          rest.forEach(([k, r]) => opts.push({ key: k, label: r.displayName ?? k, value: k }));
          return opts.map((o) => o.disabled ? <option key={o.key} disabled>{o.label}</option> : <option key={o.key} value={o.value}>{o.label}</option>);
        })()}
      </select>
      {cur && cfg ? <>
        <p style={{ margin: "0 0 8px", fontSize: 13 }}><strong style={{ color: "var(--text-bright)" }}>{cfg.displayName}</strong>{cfg.general && <span title="通用对话角色" style={{ color: "var(--amber)", marginLeft: 6 }}>★ 通用</span>}</p>
        {cfg.description && <p className="path" style={{ whiteSpace: "pre-wrap" }}>{cfg.description}</p>}
        <label>工具边界</label><div className="chips">{(cfg.tools ?? []).map((t) => { const nm = typeof t === "string" ? t : t.name; const ask2 = typeof t === "object" && t.ask; return <code key={nm}>{nm}{ask2 ? " ?" : ""}</code>; })}</div>
        <label>模型</label><p className="path">{cfg.model}</p>
        <label>模式</label><p>{cfg.readOnly ? "只读" : "可写"}</p>
        <p className="kbd-hint" style={{ textAlign: "left", marginTop: 10 }}>切换角色：空会话原地生效；已有内容的会话会以新角色开新线</p>
      </> : cfg ? <>
        <p style={{ margin: "0 0 8px", fontSize: 13 }}><strong style={{ color: "var(--text-bright)" }}>{cfg.displayName}</strong>{cfg.general && <span title="通用对话角色" style={{ color: "var(--amber)", marginLeft: 6 }}>★ 通用</span>}</p>
        {cfg.description && <p className="path" style={{ whiteSpace: "pre-wrap" }}>{cfg.description}</p>}
        <label>工具边界</label><div className="chips">{(cfg.tools ?? []).map((t) => { const nm = typeof t === "string" ? t : t.name; return <code key={nm}>{nm}</code>; })}</div>
        <label>模型</label><p className="path">{cfg.model}</p>
        <label>模式</label><p>{cfg.readOnly ? "只读" : "可写"}</p>
        <p className="kbd-hint" style={{ textAlign: "left", marginTop: 10 }}>「+ 新会话」将使用上方下拉选中的角色</p>
      </> : <p className="path">左侧选择会话后展示角色边界</p>}
    </aside>
  </section>;
}
