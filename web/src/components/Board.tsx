// Board.tsx — 工作流看板页（Task 4 自 App.tsx 拆出；列表/展开行/云效子项见 TicketList.tsx）
import "./component-inline.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { uiConfirm, uiPrompt, uiPick } from "../ui";
import { groupTickets, prevStage, sprintsOf, stageAction, STAGES, devKickoffPrompt, feKickoffPrompt, isFrontendProject, deployBadgeOf, type Stage, type Ticket, type RelatedSummary, type DeploySummary, chatRoleFor } from "../model";;
import { apiSafe, STAGE_NAME, relativeAge, } from "../lib";
import type { State } from "../ui";
import { TicketList } from "./TicketList";
import { FocusView } from "./FocusView";
import { StageTrack } from "./StageTrack";
import { ReqGroups } from "./ReqGroups";
import { Ico } from "./icons";
import { WorktreeModal } from "./WorktreeModal";
import { Modal } from "./Modal"; // PLAN-UI-UNIFY 三期：新建工单统一弹窗
import { PinSuggestModal } from "./PinSuggest";
import { DeployedSummaryModal } from "./DeployedSummary";
import { ContractWaiverButton } from "./ContractWaiverButton";
// PLAN-DEPLOY-CONFIG-UI 阶段 2：deployed 闸门在项目无 publish 块时弹首次发布引导（连接+job+环境一次配齐）
import { FirstPublishGuide, type DeployCfgView, type PublishBlock } from "../features/deploy";
import { useApp } from "../state/AppContext";
import { useTicketStore } from "../stores/ticket";
import { useAuth } from "../stores/auth";

export function Board({ onChat }: { onChat: (id: string, chatRole?: string) => void }) {
  const { project, state, selected, onSelect, onRefresh, onError } = useApp();
  const me = useAuth((s) => s.operator); // TEAM-DEPLOY A4：当前操作者（认领/owner 徽标「我」标注）
  const loaded = useTicketStore((s) => s.loaded); // 任务1：首拉完成前看板列不出「暂无工单」
  const loadError = useTicketStore((s) => s.loadError);
  const [sprintFilter, setSprintFilter] = useState("");
  const [projView, setProjView] = useState<"current" | "all">("current"); // v7-O6 全部项目
  const [view, setView] = useState<"focus" | "list" | "board" | "req">(() => ((localStorage.getItem("pi:board-view") as "focus" | "list" | "board" | "req") ?? "focus")); // PLAN-UI-UNIFY 二期批次A：默认焦点视图（左索引+右详情，dir-2 骨架）；旧三视图保留可切
    // TEAM-DEPLOY A4：看板按人筛选（owner 认领地基）——全部 / 未认领 / 各操作者
  const owners = useMemo(() => [...new Set(Object.values(state.tickets).map((t) => t.owner ?? "").filter(Boolean))].sort(), [state]);
  const [ownerFilter, setOwnerFilter] = useState("");
  const visible = useMemo(() => Object.fromEntries(Object.entries(state.tickets).filter(([, t]) => !t.id.startsWith("wecom:") && t.id !== "__global__" && (projView === "all" || (t.project ?? project) === project) && !t.archived && (!sprintFilter || (t.sprint ?? "") === sprintFilter) && (!ownerFilter || (ownerFilter === "__none__" ? !t.owner : t.owner === ownerFilter)))), [state, project, sprintFilter, projView, ownerFilter]);
  const archived = useMemo(() => Object.values(state.tickets).filter((t) => t.archived && (projView === "all" || (t.project ?? project) === project)), [state, project, projView]);
  const doArchive = async (t: Ticket, on: boolean) => { try { await api("/meta", { id: t.id, archived: on }); await onRefresh(); } catch (e: any) { onError(e.message); } };
  const groups = useMemo(() => groupTickets(visible), [visible]);
  const sprints = useMemo(() => sprintsOf(Object.fromEntries(Object.entries(state.tickets).filter(([, t]) => (t.project ?? project) === project))), [state, project]);
  const [id, setId] = useState(""); const [worktree, setWorktree] = useState("");
  // U3 ⌘K 命令面板「新建工单」：切到看板后自动聚焦编号输入框，动线零停顿
  const idInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // PLAN-UI-UNIFY 三期：新建工单弹窗化——CmdK/快捷键动线改为打开弹窗（弹窗内 autoFocus 自动聚焦编号框）
    const focus = () => { setCreateOpen(true); };
    window.addEventListener("pi:focus-create", focus);
    return () => window.removeEventListener("pi:focus-create", focus);
  }, []);
  // G3：建票时选规模档（缺省 full 向后兼容）——light=轻量流程（不建云效任务/单文件设计要点/免腾讯文档）
  const [scale, setScale] = useState<"light" | "full">("full");
  // G-2 缺陷修复快车道：建票时选工单类型（缺省 requirement 向后兼容）——bug=跳过方案分析直达修复→审查→回归（阶段分流取 cfg.bug 节）
  const [kind, setKind] = useState<"requirement" | "risk" | "bug">("requirement");
  // FE-BE P2.3：pin 智能拆票入口弹窗；FE-BE P3：deployed 确认后关联票状态汇总
  const [pinOpen, setPinOpen] = useState(false);
  const [relsum, setRelsum] = useState<{ id: string; summary: RelatedSummary[] } | null>(null);
  // PLAN-DEPLOY-CONFIG-UI 阶段 2：首次发布引导弹窗（promise 化：onResolve 回填 advance 载荷，取消/关闭 = null）
  const [deployGuide, setDeployGuide] = useState<{ ticketId: string; config: DeployCfgView; resolve: (r: { publish?: PublishBlock; environment?: string } | null) => void } | null>(null);
  const create = async () => { try { await api("/pin", { id, worktree: worktree || undefined, project, kind, scale }); setId(""); setWorktree(""); setKind("requirement"); setScale("full"); setCreateOpen(false); await onRefresh(); onSelect(id); } catch (e: any) { onError(e.message); } };
  const [createOpen, setCreateOpen] = useState(false); // PLAN-UI-UNIFY 三期：新建工单弹窗开关
  // 新建工单：worktree 目录浏览器（P1-b 声明式 WorktreeModal，替代 innerHTML 拼接）
  const [wtPick, setWtPick] = useState<{ title: string; apply: (p: string) => void } | null>(null);
  const picker = () => setWtPick({ title: "选择工作树目录", apply: setWorktree });
  const pickerFor = (t: Ticket) => setWtPick({ title: `设置工作区（worktree）——${t.id}`, apply: (p) => api("/pin", { id: t.id, worktree: p, project: t.project ?? project }).then(onRefresh).catch((err) => onError(err.message)) });
  const createWorktree = async (t: Ticket) => {
    try { await api("/worktree", { id: t.id }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  const cleanupWorktree = async (t: Ticket) => {
    if (!(await uiConfirm(`清理 ${t.id} 的 worktree？（目录与分支删除，MR 需已合并）`, { danger: true }))) return;
    try { await api("/worktree/cleanup", { id: t.id, confirm: true }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  // TEAM-DEPLOY A4：工单认领/转让（POST /tickets/claim；缺省自认领，已被他人持有=接管转让，确认一次）
  const claim = async (t: Ticket) => {
    const target = t.owner && t.owner !== me ? t.owner : "";
    if (target && !(await uiConfirm(`工单 ${t.id} 当前由 ${target} 认领，确认接管（转让给自己）？软约束——原 owner 会在事件流看到记录`))) return;
    try {
      const r = await api<{ ok: boolean; transferred: boolean; ticket: Ticket }>("/tickets/claim", { id: t.id, ...(target ? { owner: me } : {}) });
      onError(r.transferred ? `已接管 ${t.id}（原 owner ${target}，事件流可追溯）` : `已认领 ${t.id}`, "info");
      await onRefresh();
    } catch (e: any) { onError(e.message); }
  };
  const goBack = async (t: Ticket) => {
    const to = prevStage(t.stage); if (!to) return;
    try { await api("/advance", { id: t.id, to }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  // C5: 右键不再是唯一入口——「…」溢出菜单收编（右键保留）
  // 第二批任务4：列表视图复用本菜单——extra 项（回修/回退/归档）前置，低频操作不再平铺在行内
  const openTicketMenu = async (t: Ticket, extra: { value: string; label: string }[] = []) => {
    const kind = await uiPick(`工单 ${t.id} 操作`, [...extra, { value: "wt", label: "设置工作区（worktree）" }, { value: "rel", label: `关联工单（当前 ${t.related?.join("、") || "无"}）` }]);
    if (kind === null) return;
    if (kind === "fix") return repair(t);
    if (kind === "back") return goBack(t);
    if (kind === "arch") return removeTicket(t); // 确认后归档（历史保留，可在归档区恢复）
    if (kind === "rel") return setRelated(t);
    const repoPath = `~/.pi/workspaces/projects/${t.project ?? project}/repo`;
    const candidates = [...new Set([repoPath, ...Object.values(visible).filter((x) => x.worktree).map((x) => x.worktree!), t.worktree ?? ""].filter(Boolean))];
    const pick = await uiPick("设置工作区（worktree）", [...candidates.map((c) => ({ value: c, label: c })), { value: "__custom__", label: "手动输入路径…" }]);
    if (pick === null) return;
    let w = pick;
    if (pick === "__custom__") { const v = await uiPrompt("worktree 路径", t.worktree ?? ""); if (!v?.trim()) return; w = v.trim(); }
    api("/pin", { id: t.id, worktree: w, project: t.project ?? project }).then(onRefresh).catch((err) => onError(err.message));
  };
  const advance = async (t: Ticket) => {
    const a = stageAction(t.stage, t.kind); if (!a) return;
    // 风险票定性闸门（done）：按报告 CLASSIFICATION 决定去向——CODE/BOTH 回开发修码，INDEX 进复查，INCONCLUSIVE 不可推进
    let riskDoneTo: Stage | null = null;
    if (t.kind === "risk" && t.stage === "done") {
      const [art, meta] = await Promise.all([
        api<{ text: string }>(`/artifacts?id=${t.id}&stage=developing`).catch(() => null),
        api<Record<string, any>>(`/state`).then((st: any) => st?.tickets?.[t.id]?.artifacts?.developing).catch(() => null),
      ]);
      // 优先读结构化字段（execStage 落产物时解析写入，契约保证）；正文正则降级为兜底（5020 实况：结论曾写在第 33 行）
      const fieldCls = (meta as any)?.classification as string | undefined;
      const cls = (fieldCls && ["INDEX", "CODE", "BOTH", "INCONCLUSIVE"].includes(fieldCls) ? fieldCls
        : (art?.text ?? "").match(/CLASSIFICATION:\s*(INDEX|CODE|BOTH|INCONCLUSIVE)/i)?.[1]?.toUpperCase()) as string | undefined;
      if (!cls) { onError("未找到定性报告的 CLASSIFICATION 行——先在 riskbot 对话确认报告已产出"); return; }
      if (cls === "INCONCLUSIVE") { onError("定性为 INCONCLUSIVE（证据不足）——请在 riskbot 对话补充线索后重跑诊断"); return; }
      riskDoneTo = cls === "INDEX" ? "cased" : "developing";
      if (cls === "INDEX" ? !(await uiConfirm(`定性 INDEX：确认已按 DBA 建议稿执行索引变更？确认后进入修复复查（riskbot 自动对比前后指标）`, {})) : !(await uiConfirm(`定性 ${cls}：确认进入修复阶段？工单回到「开发中」（fixLoop），对话按钮将切到开发者，在 hotfix 分支修码`, {}))) return;
    }
    // G-1 部署编排 v1：deployed 闸门先选「部署环境」（配置了发布适配器才会弹）。
    // 交互口径（产品拍板 12-12）：一切人工选择点统一弹窗——自动化的是**执行**，不是**决策**；
    // 环境在选择的那一刻就随 /advance 带上去（不新增触发接口），后端 confirm 通过后自动触发发布。
    // v2（PLAN-DEPLOY-CONFIG-UI）：项目已有 publish 块 → 环境下拉照旧；无 publish 块 → 首次发布引导
    // （连接+job+环境参数值一次配齐，确认即随 advance 落盘+触发；引导弹窗内已含全信息拍板，不再叠通用确认）。
    let environment: string | undefined;
    let publishBlock: PublishBlock | undefined;
    let guided = false; // 首次引导已拍板 → 跳过通用 uiConfirm（与风险票定性闸门同款定制确认先例）
    if (a.to === "deployed") {
      // silent：内核没配发布（or 老版本）时静默跳过，不打扰「确认部署」这条主流程
      const dc = await apiSafe<DeployCfgView>("/deploy/config", undefined, { silent: true });
      if (dc?.enabled) {
        const pub = await apiSafe<{ publish: PublishBlock }>(`/projects/${encodeURIComponent(t.project ?? project)}/publish`, undefined, { silent: true });
        if (pub?.publish) {
          if (dc.environments.length) {
            const picked = await uiPick(`部署到哪个环境？（发布由 ${dc.adapter} 执行，确认后立即触发并回读状态${dc.registered ? "" : "；注意：该适配器当前未注册，会记一条「发布未知」"}）`, dc.environments.map((e) => ({ value: e.id, label: e.label ?? e.id })));
            if (picked === null) return; // 取消选环境 = 取消本次部署（不静默用缺省环境）
            environment = picked;
          }
        } else if (dc.connections && Object.keys(dc.connections).length) {
          // 无 publish 块 → 首次发布引导（发布目标/环境翻译表配齐后一次完成：落盘 workspace.json + 触发）
          const r = await new Promise<{ publish?: PublishBlock; environment?: string } | null>((resolve) => setDeployGuide({ ticketId: t.id, config: dc, resolve }));
          if (r === null) return; // 取消引导 = 取消本次部署
          guided = true;
          if (r.publish) publishBlock = r.publish;
          if (r.environment) environment = r.environment;
        } else if (dc.environments.length) {
          // 有环境但一条连接都没有：引导没法配目标——人话提示去「设置 · 发布配置」先建连接
          onError("还没有发布连接：先到「设置 · 发布配置」保存连接（地址/凭据），再回来确认部署", "warn");
          return;
        }
      }
    }
    // 人工闸门：显式确认，写清去向（confirm:true 只是参数，这里才是“人拍板”）
    // G3：下游文案按 scale 分流——light 票无云效建任务，不误导
    const effects: Partial<Record<Stage, string>> = {
      confirmed: t.scale === "light"
        ? "工单进入开发队列；对话中的分析会自动存为 picked 产物；将自动新建 developer 对话（确认实现范围后直接开发，不建云效任务）"
        : "工单进入开发队列；对话中的分析会自动存为 picked 产物；将自动新建 developer 对话（云效任务清单先确认再创建 + 开发）",
      deployed: "清除 worktree 提示会出现；云效状态同步待接入",
    };
    // 风险票 done（定性闸门）已有按结论定制的确认弹窗，跳过通用文案（否则文案「推进到已生成 Case」与实际去向不符）
    const envNote = environment ? `（部署环境：${environment}；确认后自动触发发布，状态回看板）` : "";
    if (a.confirm && !(t.kind === "risk" && t.stage === "done") && !guided && !(await uiConfirm(`人工闸门：确认将 ${t.id} 推进到「${STAGE_NAME[a.to]}」阶段？\n${effects[a.to] ? `下游：${effects[a.to]}` : ""}${envNote}`, { danger: a.to === "deployed" }))) return;
    if (a.to === "done") onError(t.kind === "risk" ? "定性报告完成，已切到 riskbot 对话——阅读报告后在此确认定性结论（INDEX/CODE）再推进" : "审查执行中：已切到审查者对话，可看实时进度（编译+审查需数分钟）", "info");
    if (a.to === "developing" && t.kind === "risk") onError("四步诊断执行中：慢SQL普查→网关影响面→测试库EXPLAIN→定性报告（10-20 分钟），已切到 riskbot 对话看实时进度", "info");
    if (a.to === "cased") onError("Case 生成中：analyst 正在按 diff+设计产出交付 Case（约 1-3 分钟），完成后看板出现 ❏ 产物徽章", "info");
    try {
      const adv = await api<{ ownerNotice?: string; relatedSummary?: RelatedSummary[]; deploy?: DeploySummary }>("/advance", { id: t.id, to: riskDoneTo ?? a.to, confirm: a.confirm, ...(environment ? { environment } : {}), ...(publishBlock ? { publish: publishBlock } : {}) });
      // TEAM-DEPLOY A4：非 owner 推进——后端软约束提示（事件已记录），toast 展示即可
      if (adv?.ownerNotice) onError(adv.ownerNotice, "warn");
      // FE-BE P3：deployed 确认响应带 relatedSummary[] → 关联票状态汇总弹窗（软提示）
      if (adv?.relatedSummary?.length) setRelsum({ id: t.id, summary: adv.relatedSummary });
      // 确认需求后：自动新建 developer 对话并注入任务（云效父/子任务 + 按设计开发），用户只需在该对话里下指令
      if (a.to === "done") onChat(t.id, t.kind === "risk" ? "riskbot" : "reviewer"); // risk 票跳 riskbot 看定性报告；需求票跳审查者对话
      if (riskDoneTo === "developing") onChat(t.id, "developer"); // 定性 CODE/BOTH：切开发者，hotfix 分支修码
      if (a.to === "cased") onChat(t.id, "analyst"); // 跳到 analyst 对话看 Case 生成进度
      if (a.to === "confirmed") {
        onChat(t.id, t.kind === "risk" ? "riskbot" : "developer"); // 只切到对应对话备好（Chat 自动对到最新线）；prompt 等下一阶段（门控只在目标阶段放行，提前发必被拒）
      }
      if (a.to === "developing") {
        if (t.kind === "risk") {
          // 风险票：advance 已自动触发 riskbot 四步诊断（execStage），这里只切到 riskbot 对话看实时进度
          onChat(t.id, "riskbot");
        } else if (isFrontendProject(t.project ?? project)) {
          // FE-BE §5C/P2.1 前端票：「开始开发」镜像 developing.frontend 指令；/prompt 不带 role——
          // 后端按 project.type 自动落 fe-developer（显式传 developer 会顶掉分流）
          onChat(t.id, "fe-developer");
          await api("/prompt", { id: t.id, message: feKickoffPrompt() }).catch((e: any) => onError(e.message));
        } else {
          // 开始开发（G3 按档分流）：light=确认范围后直接实现（不建云效任务）；full=云效父子任务清单先 ask_user 确认再创建（确认制，替换旧「直接创建」指令）。指令文案与 workflow.json developing 主/分档节同口径（devKickoffPrompt 纯函数，有单测）
          onChat(t.id, "developer");
          await api("/prompt", { id: t.id, role: "developer", message: devKickoffPrompt(t) }).catch((e: any) => onError(e.message));
        }
      }
      await onRefresh();
    } catch (e: any) {
      // C6: 执行中/非法流转不再是冷冰冰的报错——人话 + 「查看状态」行动按钮
      const msg = String(e?.message ?? e);
      if ((e as any)?.status === 409 || /执行中|勿重复/.test(msg)) onError("阶段执行中：等卡片上 ⟳ 消失再推进（可先开对话看实时进度）", "warn", { label: "查看状态", run: () => onChat(t.id, chatRoleFor(t)) });
      else if (/非法|门控|绑定|不能|拒绝/.test(msg)) onError(`${msg}——请检查阶段顺序，或先把工单切回对应阶段`, "warn", { label: "查看状态", run: () => onChat(t.id, chatRoleFor(t)) });
      else onError(msg);
    }
  };
  // v7-F7 一键回修
  const repair = async (t: Ticket) => {
    try { const r = await api<{ ok: boolean; message: string }>("/repair", { id: t.id }); onError(r.message, "info"); await onRefresh(); onChat(t.id, "developer"); }
    catch (e: any) { onError(e.message); }
  };
  const hasFail = (t: Ticket) => Object.values(t.artifacts ?? {}).some((v: any) => v?.verdict === "FAIL");
  // v7-O5 云效偏差
  const yxDrift = (t: Ticket) => {
    if (!/^HLKCRM-/.test(t.id) || !t.yxStatus) return false;
    const want = (t.stage === "confirmed" || t.stage === "developing") ? "进行中" : t.stage === "deployed" ? "已完成" : "";
    return !!want && t.yxStatus !== want;
  };
  // busy 轮询：阶段执行（reviewer 编译等）持续数分钟，按钮灰 + ⟳ 是唯一"还活着"信号
  useEffect(() => { const iv = setInterval(() => { apiSafe<State>("/state", undefined, { silent: true }).then((s) => { if (s) setStateHack({ busy: s.busy ?? [] }); }); }, 5000); return () => clearInterval(iv); }, []); // C3: 5s 轮询静默——断连由 C8 横幅提示
  const [stateHack, setStateHack] = useState<{ busy: string[] }>({ busy: [] });
  const busy = stateHack.busy;
  const [artifacts, setArtifacts] = useState<{ stage: string; verdict?: string; at: string; ref: string; reply?: string; changes?: { path: string; st: string; add?: number; del?: number }[]; changesTruncated?: boolean; run?: { model?: string; inTok?: number; outTok?: number; ms?: number } }[] | null>(null);
  // G-1 发布详情（GET /deploy/:ticketId）：徽标点开看「发生了什么」——事件时间线比一句状态更能定位问题
  const [deployInfo, setDeployInfo] = useState<{ id: string; deploy: DeploySummary | null; events: { type: string; at: string; detail: string; state?: string }[]; running: boolean; timeline: { type: string; at: string; detail: string }[] } | null>(null);
  const showDeploy = (t: Ticket) => api<{ deploy: DeploySummary | null; events: { type: string; at: string; detail: string; state?: string }[]; running: boolean; timeline: { type: string; at: string; detail: string }[] }>(`/deploy/${encodeURIComponent(t.id)}`)
    .then((d) => setDeployInfo({ id: t.id, ...d }))
    .catch((e: any) => onError(e.message));
  const [events, setEvents] = useState<{ at: string; type: string; detail: string }[]>([]);
  const [artId, setArtId] = useState("");
  const [diff, setDiff] = useState<{ path: string; diff: string } | null>(null);
  const showArtifacts = (t: Ticket) => {
    setArtId(t.id); setDiff(null);
    api<Record<string, any>>(`/artifacts?id=${encodeURIComponent(t.id)}`)
      .then((d) => setArtifacts(Object.entries(d).map(([stage, v]) => ({ stage, ...(v as any) }))))
      .catch((e: any) => onError(e.message));
    // v7-O1 事件台账时间线（替代旧 /artifacts 里永不存在的 events 字段）
    api<any[]>(`/activity?ticket=${encodeURIComponent(t.id)}&limit=80`)
      .then((rows) => setEvents((rows ?? []).map((r: any) => ({ at: new Date(r.ts ?? Date.now()).toISOString(), type: r.type, detail: r.type === "tool" ? `${r.name} ${String(JSON.stringify(r.args ?? {})).slice(0, 80)}` : r.type === "error" ? String(r.message ?? "") : r.type === "yunxiao-sync" ? `${r.status ?? ""} ${r.ok ? "OK" : r.message ?? "失败"}` : r.model ? `${r.provider ?? ""}/${r.model}` : "" }))))
      .catch(() => setEvents([]));
  };
  const loadDiff = (path: string) => api<{ path: string; diff: string }>(`/worktree/diff?id=${encodeURIComponent(artId)}&path=${encodeURIComponent(path)}`).then(setDiff).catch((e: any) => onError(e.message));
  const isSharedRepo = (t: Ticket) => !!t.worktree && !t.worktree.includes("/worktrees/") && /\/projects\/[^/]+\/repo$/.test(t.worktree.replace(/\/+$/, ""));
  // ponytail: 已上线的单点 × = 归档（不是移除）——上线的只该归档；未上线的才真移除
  // ponytail: × 一律归档（含未上线）——会话历史与产物保留，「▤ 归档」可恢复；硬删除走回收站彻底删除
  const removeTicket = async (t: Ticket) => {
    if (!(await uiConfirm(`归档工单 ${t.id}？（从看板移除，可在「▤ 归档」恢复）`))) return;
    await doArchive(t, true);
  };
  const setAlias = async (t: Ticket) => {
    const v = await uiPrompt("设置别名（对话/搜索用）", t.alias ?? "");
    if (v === null) return;
    try { await api("/meta", { id: t.id, alias: v.trim() }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  // v6.2: 关联工单（同 sprint 内选，replace 语义全量提交）
  const setRelated = async (t: Ticket) => {
    // ponytail: 前后端联动——跨项目可选，label 带项目与阶段；再点已关联的=取消
    const pool = Object.values(state.tickets).filter((x) => x.id !== t.id && !x.id.startsWith("sched:") && !x.archived);
    if (!pool.length) return onError("没有其他工单可关联", "warn");
    const picked = await uiPick(`关联工单（当前：${t.related?.join("、") || "无"}；再点已关联的=取消）`, pool.map((x) => ({ value: x.id, label: `${x.id} · ${x.project ?? "hlk"} · ${STAGE_NAME[x.stage]}${t.related?.includes(x.id) ? " ✓已关联" : ""}` })));
    if (picked === null) return;
    const next = t.related?.includes(picked!) ? t.related!.filter((x) => x !== picked) : [...(t.related ?? []), picked!]; // 再点已关联的=取消
    try { await api("/meta", { id: t.id, related: next }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  const setSprint = async (t: Ticket) => {
    const v = await uiPrompt(`归入迭代（现有：${sprints.filter(Boolean).join("、") || "无"}；留空 = 未分组）`, t.sprint ?? "");
    if (v === null) return;
    try { await api("/meta", { id: t.id, sprint: v.trim() }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  // ponytail: 计划起止/云效状态镜像——行内原生控件直编，选择即存（不碰 stage，stage 走工作流）
  const patchPlan = async (t: Ticket, fields: Partial<Ticket>) => {
    try { await api("/meta", { id: t.id, ...fields }); await onRefresh(); } catch (e: any) { onError(e.message); }
  };
  return <section className="page board-page">
    <div className="create-bar"><select aria-label="项目范围" value={projView} onChange={(e) => setProjView(e.target.value as "current" | "all")} className="think-select" title="v7-O6：切项目后旧工单不再消失"><option value="current">当前项目</option><option value="all">全部项目</option></select><select aria-label="迭代筛选" value={sprintFilter} onChange={(e) => setSprintFilter(e.target.value)} className="think-select"><option value="">全部迭代</option>{sprints.map((s) => <option key={s} value={s}>{s || "未分组"}</option>)}</select><select aria-label="负责人筛选" value={ownerFilter} onChange={(e) => setOwnerFilter(e.target.value)} className="think-select" title="TEAM-DEPLOY A4：按工单 owner 筛选（认领/转让后按人看板）"><option value="">全部负责人</option><option value="__none__">未认领</option>{owners.map((o) => <option key={o} value={o}>{o === me ? `${o}（我）` : o}</option>)}</select><span className="sprint-closure" title="迭代闭环度：已部署/总数，按项目">{(() => { // v6.2: 每迭代已部署占比
      const src = sprintFilter ? Object.fromEntries(Object.entries(state.tickets).filter(([, t]) => (t.sprint ?? "") === sprintFilter)) : Object.fromEntries(Object.entries(state.tickets).filter(([, t]) => !sprintFilter && false));
      const scope = sprintFilter ? src : state.tickets;
      const byProj: Record<string, { done: number; total: number }> = {};
      for (const t of Object.values(scope)) { if (t.id.startsWith("sched:")) continue; const p = /-fe$|front|web/i.test(t.project ?? "") ? "前端" : "后端"; byProj[p] ??= { done: 0, total: 0 }; if (t.stage === "deployed") byProj[p]!.done++; byProj[p]!.total++; }
      const txt = Object.entries(byProj).map(([p, v]) => `${p} ${v.done}/${v.total}`).join(" · ");
      return txt || "无工单";
    })()}</span><button className="primary" onClick={() => setCreateOpen(true)}>+ 新建工单</button><button className="ws-add" title="FE-BE P2.3 智能拆票：粘贴需求描述 → LLM 建议拆票（后端 1 + 前端 N）→ 人工确认批量建票并互联契约锚" onClick={() => setPinOpen(true)}>⚡ 智能拆票</button><select aria-label="视图切换" value={view} onChange={(e) => { const next = e.target.value as "focus" | "list" | "board" | "req"; setView(next); localStorage.setItem("pi:board-view", next); }} className="think-select" title="焦点=左索引+右详情（dir-2，默认）；列表=云效风工单表；看板=七阶段卡片；需求组=按 related[] 聚合的后端锚+前端成员进度网格"><option value="focus">焦点</option><option value="list">列表</option><option value="board">看板</option><option value="req">需求组</option></select></div>
    {/* PLAN-UI-UNIFY 三期：新建工单统一弹窗（lock 防丢输入；Enter 提交；CmdK 动线经 pi:focus-create 打开） */}
    {createOpen && <Modal lock title="新建工单" onClose={() => setCreateOpen(false)} className="create-ticket-modal">
      <div className="create-ticket-form">
        <label className="set-field"><span>工单编号</span><input ref={idInputRef} autoFocus aria-label="工单编号" value={id} onChange={(e) => setId(e.target.value)} placeholder="HLKCRM-0000" onKeyDown={(e) => { if (e.key === "Enter" && id) create(); }}/></label>
        <label className="set-field"><span>工单类型</span><select aria-label="工单类型" value={kind} onChange={(e) => setKind(e.target.value as "requirement" | "risk" | "bug")} title="工单类型：需求=完整流程（分析→开发→审查→回归）；缺陷修复=快车道（跳过方案分析，直达修复→审查→回归，各阶段用缺陷修复指令）；风险排查=诊断定性→修复复查。仅建票时可选"><option value="requirement">需求</option><option value="bug">缺陷修复</option><option value="risk">风险排查</option></select></label>
        <label className="set-field"><span>工单规模</span><select aria-label="工单规模" value={scale} onChange={(e) => setScale(e.target.value as "light" | "full")} title="G3 工单规模分档：light=轻量流程（确认范围后直接开发，不建云效任务/设计要点单文件/免腾讯文档）；full=完整流程（云效任务清单先确认再创建 + 00-04 分册设计文档 + 腾讯文档 Case），默认 full"><option value="full">完整流程</option><option value="light">轻量</option></select></label>
        <label className="set-field"><span>worktree（留空 = 当前项目 repo）</span><div className="btn-row"><input aria-label="worktree路径" value={worktree} onChange={(e) => setWorktree(e.target.value)} placeholder="留空 = 当前项目 repo"/><button className="ws-add" title="浏览本机目录选 worktree" onClick={picker}><Ico name="wt"/></button></div></label>
        <div className="confirm-btns"><button onClick={() => setCreateOpen(false)}>取消</button><button className="primary" disabled={!id} onClick={create}>创建</button></div>
      </div>
    </Modal>}
    {view === "req" ? <ReqGroups tickets={Object.values(visible)} busy={busy} onChat={onChat}/> : view === "list" ? <TicketList tickets={visible} busy={busy} onChat={onChat} advance={advance} pickerFor={pickerFor} showArtifacts={showArtifacts} showDeploy={showDeploy} setAlias={setAlias} setSprint={setSprint} setRelated={setRelated} patchPlan={patchPlan} yxDrift={yxDrift} openTicketMenu={openTicketMenu} claim={claim} me={me}/> : view === "focus" ? <FocusView tickets={Object.values(visible)} busy={busy} selected={selected} onSelect={onSelect} onChat={onChat} advance={advance} showArtifacts={showArtifacts} showDeploy={showDeploy}/> : <div className="board">{STAGES.map((stage) => <div className="column" key={stage}>
      <div className="column-head"><span className={`dot ${stage}`}/><strong>{STAGE_NAME[stage]}</strong><em>{groups[stage].length}</em></div>
      {groups[stage].map((t) => { const action = stageAction(t.stage, (t as any).kind); const isBusy = busy.includes(t.id); const ticketArts = Object.fromEntries(Object.entries(t.artifacts ?? {}).map(([k, v]: [string, any]) => [k, v])); return <article className={selected === t.id ? "ticket selected" : "ticket"} key={t.id} onClick={() => onSelect(t.id)} onContextMenu={(e) => { e.preventDefault(); openTicketMenu(t); }}>
        <div className="ticket-top"><code role="button" title="点击设置别名（对话/搜索用）" className="action-pointer" onClick={(e) => { e.stopPropagation(); setAlias(t); }}>{t.alias ?? t.id}</code><span role="button" title="点击归入迭代" className="action-pointer" onClick={(e) => { e.stopPropagation(); setSprint(t); }}>{isBusy ? "⟳ 执行中" : t.sprint ? `${t.sprint}` : t.project ?? "hlk"}</span>{t.contractStale && <span className="contract-stale-badge" title="FE-BE P3：后端契约在本票开发期间有更新——重读最新契约核对后回炉 developing 即清除">⚠️ 契约已更新</span>}{t.owner
          ? <span className="owner-badge" role="button" title={t.owner === me ? "我认领的工单（点按转让给自己=已是我的）" : `owner：${t.owner}（点按接管转让）`} onClick={(e) => { e.stopPropagation(); if (t.owner !== me) claim(t); }}>{t.owner === me ? "👤 我" : `👤 ${t.owner}`}</span>
          : <button className="claim-btn" title="认领这张工单（认领后事件流/审计留痕）" onClick={(e) => { e.stopPropagation(); claim(t); }}>认领</button>}{t.pendingGate && !isBusy && <span className="gate-badge" title={`人工闸门：${STAGE_NAME[t.pendingGate.stage]} 待确认（自 ${new Date(t.pendingGate.requestedAt).toLocaleString()}）`}>⏎ 待确认</span>}{t.related?.length ? <span role="button" className="gate-badge action-pointer" title={`关联工单：${t.related.join("、")}（右键工单卡可改）`} onClick={(e) => { e.stopPropagation(); setRelated(t); }}>⇄ {t.related.join(" ")}</span> : ""}{yxDrift(t) && <span className="gate-badge yx-drift" title={`云效 ${t.yxStatus} 与本地 ${STAGE_NAME[t.stage]} 不一致`}>◌ 云效</span>}{(() => { const linkedBy = Object.values(state.tickets).filter((x) => x.related?.includes(t.id)).map((x) => x.id); return linkedBy.length ? <span className="gate-badge" title={`被关联：${linkedBy.join("、")}（对方可见本单上下文）`}>⛓ {linkedBy.join(" ")}</span> : ""; })()}</div>
        <div className="ticket-track"><StageTrack stage={t.stage}/></div>
        <p>{t.worktree ? (t.worktree.split("/").pop() === (t.alias ?? t.id) ? "✓ worktree 就绪" : t.worktree.split("/").pop()) : "未钉 worktree"}{t.worktree && !isSharedRepo(t) && t.worktree.split("/").pop() !== (t.alias ?? t.id) ? <em className="branch-tag" title={t.worktree}>{t.worktree.split("/").pop()}</em> : ""}</p>
        {isSharedRepo(t) && !isBusy && <button className="shared-warn" title="与其他工单共享 repo，点击创建独立 worktree 并行开发" onClick={(e) => { e.stopPropagation(); createWorktree(t); }}>共享工作区 · 点击隔离</button>}
        <small title={t.worktree}>{new Date(t.updatedAt).toLocaleString()}</small>
        {Object.keys(ticketArts).length > 0 && <div className="artifacts-row">{Object.entries(ticketArts).map(([st, v]: [string, any]) => <button key={st} className={`verdict-badge ${v.verdict === "PASS" ? "pass" : v.verdict === "FAIL" ? "fail" : "doc"}`} title={`${STAGE_NAME[st as Stage] ?? st} 产物，点击查看`} onClick={(e) => { e.stopPropagation(); showArtifacts(t); }}>{v.verdict === "PASS" ? "✓ PASS" : v.verdict === "FAIL" ? "✕ FAIL" : `${v.verdict ?? "产物"} ${STAGE_NAME[st as Stage] ?? st}`}</button>)}</div>}
        {t.deploy && (() => { const db = deployBadgeOf(t.deploy!); return <div className="artifacts-row"><button className={`verdict-badge ${db.cls}`} title={`${db.title}\n点击查看发布事件时间线`} onClick={(e) => { e.stopPropagation(); showDeploy(t); }}>{db.label}</button></div>; })()}
        <div className="ticket-actions"><button onClick={(e) => { e.stopPropagation(); onChat(t.id, chatRoleFor(t)); }}>对话</button>{action && <button className="accent" disabled={isBusy} title={isBusy ? "阶段执行中…" : action.confirm ? `人工闸门 → ${STAGE_NAME[action.to]}` : undefined} onClick={(e) => { e.stopPropagation(); advance(t); }}>{isBusy ? "执行中" : action.label}{!isBusy && action.confirm ? " ⏎" : ""}</button>}{hasFail(t) && (t.fixAttempts ?? 0) < 2 && <button className="ws-add repair" title="一键回修（带 FAIL 摘要回 developing）" onClick={(e) => { e.stopPropagation(); repair(t); }}>⟳ 回修{(t.fixAttempts ?? 0) ? ` ${t.fixAttempts}/2` : ""}</button>}{/* P3.1 契约硬闸逃生口：done + 契约机器闸 FAIL → 安静行内按钮（仅命中时出现） */}<ContractWaiverButton t={t}/>{t.stage === "developing" && t.kind !== "risk" && <button className="ws-add" title={isFrontendProject(t.project ?? project) ? "一键开发：fe-developer 按契约在 worktree 实现（前端票）" : "一键开发：developer 按设计要点在 worktree 实现"} onClick={(e) => { e.stopPropagation(); const feKick = isFrontendProject(t.project ?? project); onChat(t.id, feKick ? "fe-developer" : "developer"); api("/prompt", { id: t.id, ...(feKick ? {} : { role: "developer" }), message: feKick ? feKickoffPrompt() : `先 find docs/ 定位设计文档（文件名含 ${t.id}），read 理解后按设计实现。不要重新分析需求，不要读 claude-README.md（无关）。完成后跑测试并汇报改动清单。` }).then(() => onRefresh()).catch((err) => onError(err.message)); }}><Ico name="play"/></button>}<button className="ws-add" title={`回退到 ${STAGE_NAME[prevStage(t.stage)!]}`} onClick={(e) => { e.stopPropagation(); goBack(t); }}><Ico name="back"/></button><button className="ws-add" title="改 worktree（目录浏览器）" onClick={(e) => { e.stopPropagation(); pickerFor(t); }}><Ico name="wt"/></button><button className="ws-add" title="更多操作：设 worktree / 关联工单（原右键菜单）" onClick={(e) => { e.stopPropagation(); openTicketMenu(t); }}><Ico name="more"/></button>{t.stage === "deployed" && t.worktree && <button className="ws-add" title="清理 worktree（MR 合并后）" onClick={(e) => { e.stopPropagation(); cleanupWorktree(t); }}><Ico name="trash"/></button>}{t.stage === "deployed" && <button className="ws-add" title="归档：工单出看板，对话移入 history/archive" onClick={(e) => { e.stopPropagation(); doArchive(t, true); }}><Ico name="archive"/></button>}<button className="ws-add" title="移除工单（历史与产物保留在磁盘）" onClick={(e) => { e.stopPropagation(); removeTicket(t); }}><Ico name="close"/></button></div>
      </article>; })}
      {loadError ? <div className="empty load-failed" role="alert">加载失败：{loadError}</div> : !loaded ? <div className="empty tl-loading">⟳ 加载中…</div> : !groups[stage].length && <div className="empty">暂无工单——在「迭代」栏输入工单号新建，或切换迭代筛选</div>}
    </div>)}</div>}
    {archived.length > 0 && <details className="trash-panel mt-3 mb-3"><summary><Ico name="archive" size={14}/> 归档（{archived.length}）——对话在 history/archive，可恢复</summary>
      {archived.map((t) => <div className="trash-row" key={t.id}><span>{t.id}{t.alias ? ` · ${t.alias}` : ""} · {t.sprint ?? "未分组"}</span><button onClick={() => doArchive(t, false)}>恢复</button></div>)}
    </details>}
    {artifacts && <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setArtifacts(null); }}>
      <div className="modal artifacts-modal"><div className="modal-head"><strong>阶段产物</strong><button className="modal-x" aria-label="关闭" onClick={() => setArtifacts(null)}>×</button></div>
        {events.length > 0 && <details open className="events-box"><summary>时间线（{events.length}）</summary>{[...events].reverse().map((ev, i) => <div className="event-row" key={i}><code className={`event-type ${ev.type}`}>{ev.type}</code><span>{ev.detail}</span><em title={new Date(ev.at).toLocaleString()}>{relativeAge(ev.at)}前</em></div>)}</details>}
        {artifacts.map((a) => <details key={a.stage} open><summary>{a.verdict ? <span className={`verdict-badge ${a.verdict === "PASS" ? "pass" : "fail"}`}>{a.verdict}</span> : "❏"} {STAGE_NAME[a.stage as Stage] ?? a.stage} <em>{new Date(a.at).toLocaleString()}</em>{a.run && <em className="run-stat" title="v7-O3 单轮成本"> {a.run.model ?? ""} {a.run.inTok ?? 0}→{a.run.outTok ?? 0} tok · {Math.round((a.run.ms ?? 0) / 1000)}s</em>}</summary>
          {a.changes?.length ? <div className="changes-list">{a.changes.map((c) => <button key={c.path} className="change-row" title="点击看 diff" onClick={() => loadDiff(c.path)}><code className={`st-${c.st}`}>{c.st}</code><span className="p">{c.path}</span>{c.add != null && <em className="add">+{c.add}</em>}{c.del != null && <em className="del">−{c.del}</em>}</button>)}{a.changesTruncated && <em className="chg-trunc">超出 200 文件已截断</em>}</div> : null}
          {diff && <pre className="diff-pre" key={diff.path}>{diff.diff || "（无未暂存 diff，可能已提交）"}</pre>}
          <pre>{a.reply || `（全文见 ${a.ref}）`}</pre></details>)}
      </div>
    </div>}
    {deployInfo && <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setDeployInfo(null); }}>
      <div className="modal artifacts-modal"><div className="modal-head"><strong>发布状态 · {deployInfo.id}</strong><button className="ws-add" title="重新拉取（发布是异步的，running 时点这里刷新）" onClick={() => { const t = state.tickets[deployInfo.id]; if (t) showDeploy(t); }}>⟳</button><button className="modal-x" aria-label="关闭" onClick={() => setDeployInfo(null)}>×</button></div>
        {deployInfo.deploy ? <div className="deploy-summary"><span className={`verdict-badge ${deployBadgeOf(deployInfo.deploy).cls}`}>{deployBadgeOf(deployInfo.deploy).label}</span>{deployInfo.running && <em className="tl-busy">回读中…</em>}<p>{deployInfo.deploy.detail ?? "（无详情）"}</p><p className="deploy-meta">适配器 {deployInfo.deploy.adapter}{deployInfo.deploy.environment ? ` · 环境 ${deployInfo.deploy.environment}` : ""}{deployInfo.deploy.target ? ` · 目标 ${deployInfo.deploy.target}` : ""}{deployInfo.deploy.deployId ? ` · 发布号 ${deployInfo.deploy.deployId}` : ""} · {new Date(deployInfo.deploy.at).toLocaleString()}</p>{deployInfo.deploy.url && <p className="deploy-meta"><a href={deployInfo.deploy.url} target="_blank" rel="noreferrer">打开发布后端页面</a></p>}</div> : <p className="empty">这张工单还没有发布记录（未配置发布适配器，或尚未从 deployed 闸门确认过）</p>}
        {deployInfo.timeline.length > 0 && <details open className="events-box"><summary>工单事件（{deployInfo.timeline.length}）</summary>{[...deployInfo.timeline].reverse().map((ev, i) => <div className="event-row" key={i}><code className={`event-type ${ev.type}`}>{ev.type}</code><span>{ev.detail}</span><em title={new Date(ev.at).toLocaleString()}>{relativeAge(ev.at)}前</em></div>)}</details>}
      </div>
    </div>}
    {wtPick && <WorktreeModal title={wtPick.title} apply={(p) => { wtPick.apply(p); setWtPick(null); }} onClose={() => setWtPick(null)} onError={onError}/>}
    {pinOpen && <PinSuggestModal onClose={() => setPinOpen(false)} onCreated={() => { setPinOpen(false); onRefresh(); }} onError={onError}/>}
    {relsum && <DeployedSummaryModal id={relsum.id} summary={relsum.summary} onClose={() => setRelsum(null)}/>}
    {deployGuide && <FirstPublishGuide ticketId={deployGuide.ticketId} config={deployGuide.config} onResolve={deployGuide.resolve} onClose={() => setDeployGuide(null)}/>}
  </section>;
}
