// flow.ts — 发布流程编排（G-1 部署编排 v1 的 kernel 侧）
//
// 一条线：deployed 人工闸门通过 → 解析配置里的目标 → 适配器触发发布 → 事件落 Ticket.events
//         → 异步轮询回读状态 → 终态再落事件 + SSE 推看板。
//
// 三条纪律：
//   1. **执行自动化，决策不自动化**：本模块只在 advance(confirm:true) 之后被调用（人已经在弹窗里拍了板、
//      也选好了环境），它不做任何「要不要发」的判断；未配置 adapter 的工单完全不经过这里（走现状）。
//   2. **零平台专名**：只认 adapter.ts 的接口；发布后端是谁、参数怎么带、状态怎么查，全在适配器里。
//   3. **发布结果不改状态机**：stage 已经在闸门通过时就落成 deployed（人拍板的是「要发」），
//      发布失败只体现在 Ticket.deploy / Ticket.events + 看板徽标上——不自动回退 stage（回退是人的决定，
//      见 owner 取舍说明）。发布是异步长任务，也绝不能因此把 advance 的响应拖住。
import { emit as busEmit } from "../bus";
import { appendTicketEvent, setTicketDeploy, type TicketEvent } from "../tickets";
import { getDeployAdapter, listDeployAdapters, type DeployAdapter, type DeployState, type DeployTarget } from "./adapter";
import { deployEnvironments, loadDeployConfig, pollCfgOf, resolveDeployTarget, type DeployConfig, type DeployEnvironmentCfg } from "./config";

export interface DeployFlowOpts {
  ticketId: string;
  project?: string;
  /** 弹窗里人工选的部署环境（/advance 的 environment 参数透传） */
  environment?: string;
  /** 显式配置（单测注入）；undefined = 读 deploy.json（mtime 缓存） */
  config?: DeployConfig | null;
  /** 显式适配器（单测 fake）；缺省按 config.adapter 查注册表 */
  adapter?: DeployAdapter;
  /** SSE 出口（缺省 core/bus.emit + 事件台账） */
  emit?: (ev: object) => void;
  pollIntervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export interface DeployFlowResult {
  ticketId: string;
  adapter: string;
  state: DeployState;
  environment?: string;
  target?: string;
  deployId?: string;
  detail?: string;
  at: string;
  /** 适配器是否真的被触发过（配置缺失/目标缺失/适配器未注册 → false） */
  triggered: boolean;
}

// 在飞登记：同工单不重复起轮询（双击 /advance 被 busyTickets 挡住，这里是第二道；重启后无记录，见取舍说明）
const inflight = new Map<string, { adapter: string; since: string }>();
export const isDeploying = (ticketId: string): boolean => inflight.has(ticketId);
export const deployingTickets = (): string[] => [...inflight.keys()];
/** 单测用：清在飞登记（生产无调用点） */
export const clearDeployInflight = (): void => { inflight.clear(); };

/** 一次性把「这次部署会不会真的触发」算清楚（advance 侧同步判断，避免无配置时起空任务/刷日志）：
 *  enabled = 配置了 adapter 且该工单 project 有目标映射（"*" 兜底）。 */
export function deployPlanFor(project?: string, config?: DeployConfig | null): {
  enabled: boolean; adapter?: string; target: DeployTarget | null; environments: DeployEnvironmentCfg[];
} {
  const cfg = config !== undefined ? config : loadDeployConfig();
  const adapter = String(cfg?.adapter ?? "").trim() || undefined;
  return { enabled: Boolean(adapter), adapter, target: resolveDeployTarget(cfg, project), environments: deployEnvironments(cfg) };
}

const errText = (e: unknown): string => String((e as { message?: string })?.message ?? e).slice(0, 300);

/**
 * 跑一次完整发布编排（触发 + 轮询到终态）。返回 null = 未配置发布（走现状，不产生任何事件/状态）。
 * 内部不抛错：一切异常都落成「发布失败/未知」的事件与状态，绝不把状态机已经完成的 deployed 回滚。
 */
export async function runDeployFlow(opts: DeployFlowOpts): Promise<DeployFlowResult | null> {
  const { ticketId, project, environment } = opts;
  const cfg = opts.config !== undefined ? opts.config : loadDeployConfig();
  const adapterName = String(cfg?.adapter ?? "").trim();
  if (!adapterName) return null; // 未配置 adapter：现状（不触发发布、不落事件）

  const nowIso = () => (opts.now?.() ?? new Date()).toISOString();
  const notify = opts.emit ?? ((ev: object) => busEmit(ev));
  const record = (ev: Omit<TicketEvent, "at">) => {
    try { appendTicketEvent(ticketId, { at: nowIso(), ...ev }); }
    catch (e) { console.error(`[deploy] ${ticketId} 事件落盘失败（不阻断发布）:`, errText(e)); }
  };
  const saveSummary = (patch: { state: DeployState; detail?: string; deployId?: string; url?: string; target?: string }) => {
    try { setTicketDeploy(ticketId, { at: nowIso(), adapter: adapterName, ...(environment ? { environment } : {}), ...patch }); }
    catch (e) { console.error(`[deploy] ${ticketId} 发布状态落盘失败（不阻断发布）:`, errText(e)); }
  };
  const result = (state: DeployState, triggered: boolean, extra: Partial<DeployFlowResult> = {}): DeployFlowResult =>
    ({ ticketId, adapter: adapterName, state, at: nowIso(), triggered, ...(environment ? { environment } : {}), ...extra });

  const adapter = opts.adapter ?? getDeployAdapter(adapterName);
  if (!adapter) {
    const detail = `发布适配器 ${adapterName} 未注册（已注册：${listDeployAdapters().join("、") || "无"}）——检查 deploy.json 的 adapter 名字`;
    record({ type: "deploy", state: "unknown", detail });
    saveSummary({ state: "unknown", detail });
    notify({ key: `${ticketId}:system`, type: "deploy", ticket: ticketId, adapter: adapterName, state: "unknown", detail, at: nowIso() });
    return result("unknown", false, { detail });
  }

  const target = resolveDeployTarget(cfg, project, environment);
  if (!target) {
    const detail = `未配置发布目标：project=${project ?? "(未指定)"} 在 deploy.json targets 里没有映射（也无 "*" 兜底）`;
    record({ type: "deploy", state: "unknown", detail });
    saveSummary({ state: "unknown", detail });
    notify({ key: `${ticketId}:system`, type: "deploy", ticket: ticketId, adapter: adapterName, state: "unknown", detail, at: nowIso() });
    return result("unknown", false, { detail });
  }

  if (inflight.has(ticketId)) {
    console.warn(`[deploy] ${ticketId} 已在发布中（${inflight.get(ticketId)?.adapter}），本次不重复触发`);
    return null;
  }
  inflight.set(ticketId, { adapter: adapterName, since: nowIso() });
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const { intervalMs, timeoutMs } = pollCfgOf(cfg);
  const interval = opts.pollIntervalMs ?? intervalMs;
  const limit = opts.timeoutMs ?? timeoutMs;

  try {
    // 1) 触发前的乐观状态：看板立刻能看到「发布中」（人工已拍板，触发只是执行）
    saveSummary({ state: "running", detail: "触发发布中…", target: target.id });
    notify({ key: `${ticketId}:system`, type: "deploy", ticket: ticketId, adapter: adapterName, state: "running", target: target.id, ...(environment ? { environment } : {}), at: nowIso() });

    // 2) 触发（适配器内的一切平台细节都在适配器里）
    let handle: { deployId: string; url?: string };
    try {
      handle = await adapter.deploy({ ticketId, project, environment, target, options: cfg?.options });
    } catch (e) {
      const detail = `触发失败：${errText(e)}`;
      record({ type: "deploy-done", state: "failure", detail, adapter: adapterName, ...(environment ? { environment } : {}) });
      saveSummary({ state: "failure", detail, target: target.id });
      notify({ key: `${ticketId}:system`, type: "deploy-done", ticket: ticketId, adapter: adapterName, state: "failure", detail, at: nowIso() });
      return result("failure", false, { detail, target: target.id });
    }

    // 3) 已触发事件：detail 里带 adapter / deployId / 环境（人可据此去发布后端核对）
    record({
      type: "deploy", state: "running",
      detail: `已触发发布：adapter=${adapterName} deployId=${handle.deployId} 环境=${environment || "未指定"}`,
      adapter: adapterName, deployId: handle.deployId, ...(environment ? { environment } : {}),
    });
    saveSummary({ state: "running", detail: "发布中…", target: target.id, deployId: handle.deployId, ...(handle.url ? { url: handle.url } : {}) });
    notify({ key: `${ticketId}:system`, type: "deploy", ticket: ticketId, adapter: adapterName, state: "running", deployId: handle.deployId, url: handle.url, ...(environment ? { environment } : {}), at: nowIso() });

    // 4) 异步回读直到终态（或超时 → unknown，如实说清而不是谎报成功）
    let state: DeployState = "running";
    let detail: string | undefined;
    let url: string | undefined = handle.url;
    const deadline = Date.now() + limit;
    for (;;) {
      let st;
      try { st = await adapter.status(handle.deployId, { options: cfg?.options }); }
      catch (e) { st = { state: "unknown" as DeployState, detail: `状态回读异常：${errText(e)}` }; }
      state = st.state; detail = st.detail; url = st.url ?? url;
      if (state !== "running") break;
      if (Date.now() >= deadline) { state = "unknown"; detail = `回读超时（${Math.round(limit / 1000)}s 仍非终态）——发布后端可能仍在执行`; break; }
      await sleep(interval);
    }

    // 5) 终态落盘 + 推看板（state 只影响徽标与事件，不动 stage）
    const doneDetail = `发布${state === "success" ? "成功" : state === "failure" ? "失败" : "状态未知"}${detail ? `：${detail}` : ""}（adapter=${adapterName} deployId=${handle.deployId} 环境=${environment || "未指定"}）`;
    record({ type: "deploy-done", state, detail: doneDetail, adapter: adapterName, deployId: handle.deployId, ...(environment ? { environment } : {}) });
    saveSummary({ state, detail: doneDetail, target: target.id, deployId: handle.deployId, ...(url ? { url } : {}) });
    notify({ key: `${ticketId}:system`, type: "deploy-done", ticket: ticketId, adapter: adapterName, state, deployId: handle.deployId, detail: doneDetail, at: nowIso() });
    return result(state, true, { target: target.id, deployId: handle.deployId, detail: doneDetail });
  } finally {
    inflight.delete(ticketId);
  }
}

/**
 * 非阻塞调度（advance 的唯一接入点）：立刻返回，发布在后台跑。
 * 未配置 adapter / 该 project 无目标映射 → scheduled:false，一个字节都不写（= 现状）。
 */
export function scheduleDeploy(opts: DeployFlowOpts): { scheduled: boolean; promise?: Promise<DeployFlowResult | null> } {
  const plan = deployPlanFor(opts.project, opts.config);
  if (!plan.enabled || !plan.target) return { scheduled: false };
  if (inflight.has(opts.ticketId)) return { scheduled: false };
  const promise = runDeployFlow(opts).catch((e) => {
    // 兜底：runDeployFlow 自身已吞异常，这里只防未预见路径——发布失败绝不冒泡去影响已完成的 deployed
    console.error(`[deploy] ${opts.ticketId} 发布编排异常（不影响已 deployed 的状态）:`, errText(e));
    return null;
  });
  return { scheduled: true, promise };
}
