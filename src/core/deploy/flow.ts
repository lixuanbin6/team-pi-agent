// flow.ts — 发布流程编排（部署编排 kernel 侧；v2：项目 publish 块驱动，PLAN-DEPLOY-CONFIG-UI §1/§2）
//
// 一条线：deployed 人工闸门通过 → 解析项目 publish 块（连接→适配器/选项；envParams 翻译业务环境）
//         → 适配器触发发布 → 事件落 Ticket.events → 异步轮询回读状态 → 终态再落事件 + SSE 推看板。
//
// 三条纪律：
//   1. **执行自动化，决策不自动化**：本模块只在 advance(confirm:true) 之后被调用（人已经在弹窗里拍了板、
//      也选好了环境），它不做任何「要不要发」的判断；项目无 publish 块的工单完全不经过这里（走现状）。
//   2. **零平台专名**：只认 adapter.ts 的接口；发布后端是谁、参数怎么带、状态怎么查，全在适配器里。
//      业务环境 id → 适配器参数值的翻译是纯数据（publish.envParams），适配器只见参数值。
//   3. **发布结果不改状态机**：stage 已经在闸门通过时就落成 deployed（人拍板的是「要发」），
//      发布失败只体现在 Ticket.deploy / Ticket.events + 看板徽标上——不自动回退 stage（回退是人的决定）。
//      发布是异步长任务，也绝不能因此把 advance 的响应拖住。
import { emit as busEmit } from "../bus";
import { appendTicketEvent, setTicketDeploy, type TicketEvent } from "../tickets";
import { getDeployAdapter, listDeployAdapters, type DeployAdapter, type DeployState, type DeployTarget } from "./adapter";
import { deployEnvironments, loadDeployConfig, pollCfgOf, resolvePublishTarget, translateEnvForAdapter, type DeployConfig, type DeployEnvironmentCfg, type PublishBlock } from "./config";
import { loadPublishBlock } from "./publish";

export interface DeployFlowOpts {
  ticketId: string;
  project?: string;
  /** 弹窗里人工选的部署环境 id（业务语义；触发前经 publish.envParams 翻译成适配器参数值） */
  environment?: string;
  /** 项目 publish 块（显式注入优先；undefined = 从项目 workspace.json 现读；null = 明确无块） */
  publish?: PublishBlock | null;
  /** 显式配置（单测注入）；undefined = 读 deploy.json（mtime 缓存） */
  config?: DeployConfig | null;
  /** 显式适配器（单测 fake）；缺省按 publish 连接的 adapter 查注册表 */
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
  /** 适配器是否真的被触发过（无 publish 块/连接缺失/目标缺失/适配器未注册 → false） */
  triggered: boolean;
}

// 在飞登记：同工单不重复起轮询（双击 /advance 被 busyTickets 挡住，这里是第二道；重启后无记录，见取舍说明）
const inflight = new Map<string, { adapter: string; since: string }>();
export const isDeploying = (ticketId: string): boolean => inflight.has(ticketId);
export const deployingTickets = (): string[] => [...inflight.keys()];
/** 单测用：清在飞登记（生产无调用点） */
export const clearDeployInflight = (): void => { inflight.clear(); };

/** 一次性把「这次部署会不会真的触发」算清楚（advance 侧同步判断，避免无配置时起空任务/刷日志）：
 *  enabled = 项目有 publish 块 + 引用的连接存在且 adapter 非空 + target 非空。
 *  三个入参都可选注入（单测）；undefined 一律现读（deploy.json / 项目 workspace.json）。 */
export function deployPlanFor(project?: string, config?: DeployConfig | null, publish?: PublishBlock | null): {
  enabled: boolean; adapter?: string; target: DeployTarget | null; environments: DeployEnvironmentCfg[];
  options?: Record<string, unknown>; publish: PublishBlock | null;
} {
  const cfg = config !== undefined ? config : loadDeployConfig();
  const pub = publish !== undefined ? publish : loadPublishBlock(project);
  const connName = String(pub?.connection ?? "").trim();
  const conn = connName ? cfg?.connections?.[connName] : undefined;
  const adapter = String(conn?.adapter ?? "").trim() || undefined;
  const target = resolvePublishTarget(pub);
  return {
    enabled: Boolean(adapter && target),
    adapter, target, environments: deployEnvironments(cfg),
    options: conn?.options, publish: pub ?? null,
  };
}

const errText = (e: unknown): string => String((e as { message?: string })?.message ?? e).slice(0, 300);

/**
 * 跑一次完整发布编排（触发 + 轮询到终态）。返回 null = 项目无 publish 块（未配置发布，走现状，不产生任何事件/状态）。
 * 内部不抛错：一切异常都落成「发布失败/未知」的事件与状态，绝不把状态机已经完成的 deployed 回滚。
 */
export async function runDeployFlow(opts: DeployFlowOpts): Promise<DeployFlowResult | null> {
  const { ticketId, project, environment } = opts;
  const cfg = opts.config !== undefined ? opts.config : loadDeployConfig();
  const pub = opts.publish !== undefined ? opts.publish : loadPublishBlock(project);
  if (!pub) return null; // 无 publish 块：现状（不触发发布、不落事件）

  const connName = String(pub.connection ?? "").trim();
  const conn = connName ? cfg?.connections?.[connName] : undefined;
  const adapterName = String(conn?.adapter ?? "").trim();

  const nowIso = () => (opts.now?.() ?? new Date()).toISOString();
  const notify = opts.emit ?? ((ev: object) => busEmit(ev));
  const record = (ev: Omit<TicketEvent, "at">) => {
    try { appendTicketEvent(ticketId, { at: nowIso(), ...ev }); }
    catch (e) { console.error(`[deploy] ${ticketId} 事件落盘失败（不阻断发布）:`, errText(e)); }
  };
  const saveSummary = (patch: { state: DeployState; detail?: string; deployId?: string; url?: string; target?: string }) => {
    try { setTicketDeploy(ticketId, { at: nowIso(), adapter: sumAdapter, ...(environment ? { environment } : {}), ...patch }); }
    catch (e) { console.error(`[deploy] ${ticketId} 发布状态落盘失败（不阻断发布）:`, errText(e)); }
  };
  // DeploySummary.adapter 必填：连接缺失/未注册等配置性失败时用连接名/占位，人从事件详情看真因
  const sumAdapter = adapterName || connName || "unknown";
  const result = (state: DeployState, triggered: boolean, extra: Partial<DeployFlowResult> = {}): DeployFlowResult =>
    ({ ticketId, adapter: adapterName, state, at: nowIso(), triggered, ...(environment ? { environment } : {}), ...extra });
  /** 配置性失败（连接缺失/未注册/无目标）：事件 + 摘要如实落盘，人看得到原因，但 stage 不动 */
  const configFail = (detail: string) => {
    record({ type: "deploy", state: "unknown", detail });
    saveSummary({ state: "unknown", detail, ...(pub.target ? { target: pub.target } : {}) });
    notify({ key: `${ticketId}:system`, type: "deploy", ticket: ticketId, ...(adapterName ? { adapter: adapterName } : {}), state: "unknown", detail, at: nowIso() });
    return result("unknown", false, { detail });
  };

  if (!connName || !conn) {
    const known = Object.keys(cfg?.connections ?? {}).join("、") || "无";
    return configFail(`发布连接 ${connName || "(空)"} 未在部署配置里定义（现有连接：${known}）——检查项目 publish 块或部署配置`);
  }
  const adapter = opts.adapter ?? getDeployAdapter(adapterName);
  if (!adapter) {
    return configFail(`连接 ${connName} 的发布适配器 ${adapterName} 未注册（已注册：${listDeployAdapters().join("、") || "无"}）——检查部署配置的 adapter 名字`);
  }
  const target = resolvePublishTarget(pub);
  if (!target) {
    return configFail(`项目 publish 块缺 target（发布目标/job 名）——重新走首次发布引导或编辑项目 workspace.json`);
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
  // 业务环境 → 适配器参数值（纯数据翻译；适配器不见业务环境概念，只收参数值）
  const adapterEnv = translateEnvForAdapter(pub, environment);

  try {
    // 1) 触发前的乐观状态：看板立刻能看到「发布中」（人工已拍板，触发只是执行）
    saveSummary({ state: "running", detail: "触发发布中…", target: target.id });
    notify({ key: `${ticketId}:system`, type: "deploy", ticket: ticketId, adapter: adapterName, state: "running", target: target.id, ...(environment ? { environment } : {}), at: nowIso() });

    // 2) 触发（适配器内的一切平台细节都在适配器里；options 是连接的适配器专属配置）
    let handle: { deployId: string; url?: string };
    try {
      handle = await adapter.deploy({ ticketId, project, environment: adapterEnv, target, options: conn.options });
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
      detail: `已触发发布：adapter=${adapterName} deployId=${handle.deployId} 环境=${environment || "未指定"}${adapterEnv && adapterEnv !== environment ? `（参数值 ${adapterEnv}）` : ""}`,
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
      try { st = await adapter.status(handle.deployId, { options: conn.options }); }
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
 * 项目无 publish 块 / 连接缺失 / 无目标 → scheduled:false，一个字节都不写（= 现状）。
 */
export function scheduleDeploy(opts: DeployFlowOpts): { scheduled: boolean; promise?: Promise<DeployFlowResult | null> } {
  const plan = deployPlanFor(opts.project, opts.config, opts.publish);
  if (!plan.enabled || !plan.target) return { scheduled: false };
  if (inflight.has(opts.ticketId)) return { scheduled: false };
  const promise = runDeployFlow(opts).catch((e) => {
    // 兜底：runDeployFlow 自身已吞异常，这里只防未预见路径——发布失败绝不冒泡去影响已完成的 deployed
    console.error(`[deploy] ${opts.ticketId} 发布编排异常（不影响已 deployed 的状态）:`, errText(e));
    return null;
  });
  return { scheduled: true, promise };
}
