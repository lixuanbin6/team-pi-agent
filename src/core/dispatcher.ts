// dispatcher.ts — 模式 C H4：中心任务派发器（把「待执行工单」主动推给在线 Runner：在线 → 干活）
// 架构依据：product/ARCH-HYBRID-2026-12-19.md（任务分发 = 工单队列 → 按能力+在线状态派发；超时回收重派；
//   「执行不下发遥控」——中心派发「做什么」（工单+边界声明），客户端自治「怎么执行」）。
// 通道：复用 H2 enqueueForRunner 广播队列（tool = 首个资源需求标签；载荷 = 工单执行指令 args）——
//   现役瘦代理按工具语义执行（labels[0]=bash 且带 command 时本机即可执行，走既有确认卡）；
//   客户端 kernel runner 模块（后续批次）消费 kind:"ticket-dispatch" 载荷自治执行整个工单。
// 队列语义：进程内存（同 H2 瞬态口径——重启即丢；工单本体在 state.json 不受影响，operator 可 requeue/再推进）。
// 状态机：pending →(匹配在线 runner，通道下发)→ dispatched →(hub 租约观测)→ running →(回报)→ done/failed；
//   超时/离线回收 → attempts+1 → 未超预算回 pending（自动重派），超预算 expired（终态，operator requeue 重开）。
// 单持有者：同工单同阶段仅允许一个在途派发（pending/dispatched/running 占锁；终态释放）——重复入队拒绝。
// 灰度：TEAM_PI_DISPATCH_ENABLED 总闸（默认关 = 全部既有部署零行为变化）；TEAM_PI_DISPATCH_AUTO 自动入队分闸
//   （默认关，advance 进 developing 时的自动入队单独控）。注意：不与 G-R1 对话路由的 DISPATCH_ENABLED 共用
//   ——两个功能独立灰度，避免「开对话路由连带把工单推向 runner」的误开面。
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "./paths";
import {
  enqueueForRunner, listRunners, remoteCallStatus, runnersFile,
  type RemoteCallError, type RemoteCallResult,
} from "./runner-hub";
import { loadState } from "./tickets";

type Env = Record<string, string | undefined>;

// ---------- 灰度开关（同 runnerRouteEnabled / dispatchEnabled 模式：env 可注入，单测友好） ----------
const TRUTHY = ["1", "true", "on", "yes"];
const envOn = (v: string | undefined) => TRUTHY.includes(String(v ?? "").trim().toLowerCase());
/** 总闸：默认关。关 = enqueueDispatch / 派发循环推新全部拒绝（已有队列在途项仍自然 drain 到终态） */
export function dispatchPushEnabled(env: Env = process.env): boolean {
  return envOn(env.TEAM_PI_DISPATCH_ENABLED);
}
/** 自动入队分闸：工单进 developing 时 advance 是否自动入队（总闸开才生效；默认关） */
export function dispatchAutoEnabled(env: Env = process.env): boolean {
  return dispatchPushEnabled(env) && envOn(env.TEAM_PI_DISPATCH_AUTO);
}

// ---------- 可配参数（env 可注入；默认值 = 派发循环 2s / 单次尝试超时 900s / 最多 2 次尝试） ----------
const positiveInt = (v: string | undefined, dflt: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : dflt;
};
/** 派发循环扫描间隔（缺省 2s：匹配在线 runner 的延迟上界） */
export const DISPATCH_INTERVAL_DEFAULT_MS = 2_000;
/** 单次尝试超时（缺省 900s = H2 通道上限 REMOTE_CALL_TIMEOUT_MAX_MS，hub 侧再 clamp 一道） */
export const DISPATCH_TIMEOUT_DEFAULT_MS = 900_000;
/** 最多尝试次数（缺省 2 = 首派 + 1 次自动重派；超预算 → expired 终态等人工） */
export const DISPATCH_MAX_ATTEMPTS_DEFAULT = 2;
export const dispatchIntervalMs = (env: Env = process.env) => positiveInt(env.DISPATCH_INTERVAL_MS, DISPATCH_INTERVAL_DEFAULT_MS);
export const dispatchTimeoutMs = (env: Env = process.env) => positiveInt(env.DISPATCH_TIMEOUT_MS, DISPATCH_TIMEOUT_DEFAULT_MS);
export const dispatchMaxAttempts = (env: Env = process.env) => positiveInt(env.DISPATCH_MAX_ATTEMPTS, DISPATCH_MAX_ATTEMPTS_DEFAULT);
/** 自动入队缺省资源需求标签（逗号分隔、去重；缺省 bash——现役代理普遍声明的基础能力） */
export function dispatchDefaultLabels(env: Env = process.env): string[] {
  const parsed = [...new Set(String(env.TEAM_PI_DISPATCH_LABELS ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
  return parsed.length ? parsed : ["bash"];
}

// ---------- 结构化错误（路由层按 code 映射 HTTP 状态） ----------
export type DispatchErrorCode = "disabled" | "locked" | "in-flight" | "unknown-ticket" | "unknown-task" | "bad-request";
export class DispatchError extends Error {
  code: DispatchErrorCode;
  constructor(code: DispatchErrorCode, message: string) {
    super(message);
    this.name = "DispatchError";
    this.code = code;
  }
}

// ---------- 队列数据形态 ----------
export type DispatchState = "pending" | "dispatched" | "running" | "done" | "failed" | "expired";
const ACTIVE_STATES: DispatchState[] = ["pending", "dispatched", "running"];
export const isActiveState = (s: DispatchState) => ACTIVE_STATES.includes(s);

export interface DispatchTask {
  id: string;               // d-<hex12>
  ticketId: string;
  stage: string;            // 工单阶段（缺省 developing；派发器不校验枚举——transport 层，前向兼容新阶段）
  labels: string[];         // 资源需求标签：runner 能力声明须全部命中才可承接
  command?: string;         // 可执行形态（可选）：labels[0]=bash 的现役代理可直接执行（走确认卡）
  instruction: string;      // 载荷描述：给 runner 的「做什么」（工单+边界声明）
  state: DispatchState;
  attempts: number;         // 已回收次数（超时/离线计一次；no-runner/队列满不烧次数）
  holder?: string;          // 当前持有 runner 名（dispatch=匹配目标；running=租约观测校正）
  matched?: string;         // dispatch 时按能力匹配到的 runner 名
  callId?: string;          // H2 通道在途调用 id（c-<同 task hex>，一一对应）
  lastError?: string;
  result?: string;          // 回报摘要（ok:true 时截前 500 字）
  createdAt: number;
  updatedAt: number;
}

const tasks = new Map<string, DispatchTask>();
/** 在途锁：`${ticketId}:${stage}` → taskId（终态释放）。单工单单持有者的实现载体 */
const activeByKey = new Map<string, string>();

/** 单测重置：清空队列/锁/循环定时器（不 reject 在途 promise——handler 落在孤儿对象上无害） */
export function __resetDispatcherForTest(): void {
  stopDispatchLoop();
  tasks.clear();
  activeByKey.clear();
}

// ---------- 入队（触发源：advance 自动入队 / POST /dispatch/enqueue 手动推单） ----------
export interface EnqueueOpts {
  stage?: string;
  labels?: string[];
  command?: string;
  instruction?: string;
  env?: Env;
  now?: number;
  /** 缺省查 state.json 真实工单（手动推单防呆）；advance 自动入队/单测可注入覆盖 */
  ticketExists?: (id: string) => boolean;
  /** 灰度注入（缺省读 env） */
  enabled?: boolean;
}

const defaultTicketExists = (id: string): boolean => {
  try { return Boolean(loadState().tickets[id]); } catch { return false; }
};

function normalizeLabels(input: string[] | undefined): string[] {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.map((x) => String(x).trim()).filter(Boolean))];
}

export function enqueueDispatch(ticketId: string, opts: EnqueueOpts = {}): DispatchTask {
  const env = opts.env ?? process.env;
  if (!(opts.enabled ?? dispatchPushEnabled(env))) {
    throw new DispatchError("disabled", "任务派发器未启用（TEAM_PI_DISPATCH_ENABLED=1 开启；灰度默认关）");
  }
  const id = String(ticketId ?? "").trim();
  if (!id) throw new DispatchError("unknown-ticket", "缺少 ticketId");
  // F-1 对话即任务包：c- 独立会话也是合法派发对象（Pi Desk 对话派回本机执行）——
  // 会话不在 state.json，经 convs 域校验（convs.json 有记录或新会话直接放行——对话天然可新建）
  const isConv = id.startsWith("c-");
  if (!isConv && !(opts.ticketExists ?? defaultTicketExists)(id)) {
    throw new DispatchError("unknown-ticket", `未知工单 ${id}（state.json 无此票——派发只接受真实工单）`);
  }
  const stage = String(opts.stage ?? "").trim() || "developing";
  const labels = normalizeLabels(opts.labels ?? dispatchDefaultLabels(env));
  if (!labels.length) throw new DispatchError("bad-request", "资源需求标签为空（labels 缺省取 TEAM_PI_DISPATCH_LABELS，再缺省 bash）");
  const key = `${id}:${stage}`;
  const existingId = activeByKey.get(key);
  if (existingId) {
    const ex = tasks.get(existingId);
    throw new DispatchError("locked", `工单 ${id} 阶段 ${stage} 已有在途派发（${ex?.state ?? "?"}${ex?.holder ? `，持有者 ${ex.holder}` : ""}）——同工单同阶段单持有者，重复派发拒绝`);
  }
  const now = opts.now ?? Date.now();
  const command = String(opts.command ?? "").trim();
  const task: DispatchTask = {
    id: `d-${randomBytes(6).toString("hex")}`,
    ticketId: id, stage, labels,
    ...(command ? { command } : {}),
    instruction: String(opts.instruction ?? "").trim()
      || (command ? `执行指令：${command}` : `工单 ${id} 进入 ${stage}，待本机执行（能力要求：${labels.join("、")}）`),
    state: "pending", attempts: 0,
    createdAt: now, updatedAt: now,
  };
  tasks.set(task.id, task);
  activeByKey.set(key, task.id);
  return task;
}

// ---------- 状态流转辅助 ----------
/** 终态释放锁（在途键归属自己才删——requeue 后旧 id 残留防御） */
function releaseLock(t: DispatchTask): void {
  const key = `${t.ticketId}:${t.stage}`;
  if (activeByKey.get(key) === t.id) activeByKey.delete(key);
}

const briefResult = (r: unknown): string => {
  const text = typeof r === "string" ? r : JSON.stringify(r) ?? "";
  return text.length > 500 ? `${text.slice(0, 500)}…(${text.length} 字符)` : text;
};

/** 回报结算：ok:true → done；ok:false → failed（runner 明确说干不了 = 拿到结果，不自动重试烧预算） */
function settle(t: DispatchTask, r: RemoteCallResult, now: number): void {
  t.updatedAt = now;
  if (r.ok) {
    t.state = "done";
    t.result = r.result !== undefined ? briefResult(r.result) : undefined;
    t.lastError = undefined;
  } else {
    t.state = "failed";
    t.lastError = r.error ?? "runner 回报执行失败";
    t.result = r.error; // failed 也带错误结果（调试/看板可见——之前 result 空导致失败原因黑盒）
  }
  releaseLock(t);
}

/** 回收：超时/离线烧一次预算，未超 → pending 自动重派；超 → expired 终态。
 *  no-runner / queue-full = 没真正出发，不烧次数，原地回 pending。 */
function reclaim(t: DispatchTask, e: unknown, env: Env, now: number): void {
  const code = (e as RemoteCallError)?.code ?? "timeout";
  const msg = (e as Error)?.message ?? String(e);
  t.callId = undefined;
  t.holder = undefined;
  if (code === "no-runner" || code === "queue-full") {
    t.state = "pending";
    t.lastError = msg;
    t.updatedAt = now;
    return;
  }
  t.attempts += 1;
  if (t.attempts >= dispatchMaxAttempts(env)) {
    t.state = "expired";
    t.lastError = `${msg}（已重试 ${t.attempts} 次，派发放弃——人工 requeue 重开）`;
  } else {
    t.state = "pending";
    t.lastError = `${msg}（第 ${t.attempts} 次回收，自动重派）`;
  }
  t.updatedAt = now;
  releaseLock(t);
}

// ---------- 派发循环（核心一拍：dispatchTick；setInterval 只是它的节拍器） ----------
export interface DispatchDeps {
  env?: Env;
  file?: string;                          // runners.json 注入（单测隔离）
  now?: () => number;
  enqueue?: typeof enqueueForRunner;      // H2 通道注入（超时/回收路径单测用替身）
  status?: typeof remoteCallStatus;       // 租约观测注入
  runners?: typeof listRunners;           // 在线清单注入
}

/** 派发载荷：工单执行指令（中心说「做什么」，客户端自治「怎么执行」） */
function dispatchArgs(t: DispatchTask): Record<string, unknown> {
  // D-5 任务包：带 worktree（本机模式项目的 worktree 在成员本机——客户端本地循环用）
  let worktree: string | undefined;
  let project: string | undefined;
  try {
    const s = JSON.parse(readFileSync(join(WF_ROOT, "state.json"), "utf8")) as { tickets?: Record<string, { worktree?: string; project?: string }> };
    worktree = s.tickets?.[t.ticketId]?.worktree;
    project = s.tickets?.[t.ticketId]?.project;
  } catch { /* state 读不到就不带（客户端按指令自行定位） */ }
  return {
    kind: "ticket-dispatch",
    ticketId: t.ticketId,
    stage: t.stage,
    labels: [...t.labels],
    instruction: t.instruction,
    ...(project ? { project } : {}),
    ...(worktree ? { worktree } : {}),
    ...(t.command ? { command: t.command } : {}),
  };
}

function pushTask(t: DispatchTask, runner: { id: string; name: string }, deps: DispatchDeps): void {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const enqueue = deps.enqueue ?? enqueueForRunner;
  const file = deps.file ?? runnersFile();
  const timeoutMs = dispatchTimeoutMs(env);
  const callId = `c-${t.id.slice(2)}`; // 与 task id 一一对应（hub callId 风格 c-<hex>）
  t.state = "dispatched";
  t.callId = callId;
  t.matched = runner.name;
  t.holder = runner.name; // 先记匹配目标；下一拍租约观测校正为实际承接者
  t.updatedAt = now();
  // D-5：labels 含 task-package → 派发任务包（agent 循环任务）而非单命令；
  // 任务包 args 携带工单上下文（客户端本地循环用：个人 key 直连模型+本机工具，完成后回传摘要）。
  const isTaskPackage = t.labels.includes("task-package");
  const tool = t.labels[0]!; // task-package 已声明为 runner 正式能力（poll 按 capability 队列领取）
  const da = dispatchArgs(t);
  const args = isTaskPackage
    ? { ticketId: t.ticketId, stage: t.stage, instruction: t.instruction, project: da.project, ...(da.worktree ? { worktree: da.worktree } : {}) }
    : da;
  enqueue({ callId, tool, timeoutMs, args }, { file })
    .then((r) => settle(t, r, now()))
    .catch((e) => reclaim(t, e, env, now()));
}

/**
 * 派发循环一拍：
 * ① dispatched → running：hub 租约观测（runner poll 领走后 leasedTo 可见）；
 * ② pending → dispatched：灰度开时按「labels 全部命中 + 在线」匹配 runner，经 H2 通道下发；
 *    无匹配挂起（等下一拍），不拒绝不烧预算。灰度关时只 drain 在途，不推新。
 */
export function dispatchTick(deps: DispatchDeps = {}): { pushed: number; leased: number; pending: number } {
  const env = deps.env ?? process.env;
  const file = deps.file ?? runnersFile();
  const now = deps.now ?? Date.now;
  const runners = deps.runners ?? listRunners;
  const status = deps.status ?? remoteCallStatus;
  let leased = 0;
  for (const t of tasks.values()) {
    if (t.state !== "dispatched" || !t.callId) continue;
    const st = status(t.callId);
    if (st?.state === "leased") {
      const holderName = runners({ file, now: now() }).find((r) => r.id === st.leasedTo)?.name;
      t.state = "running";
      if (holderName) t.holder = holderName;
      t.updatedAt = now();
      leased++;
    }
  }
  let pushed = 0;
  if (dispatchPushEnabled(env)) {
    const online = runners({ file, now: now() }).filter((r) => r.online);
    for (const t of [...tasks.values()]
      .filter((x) => x.state === "pending")
      .sort((a, b) => a.createdAt - b.createdAt)) {
      // D-5：task-package 标签特判——任务包是「agent 循环任务」，任意在线 runner 可承接
      // （本机工具全量内置；模型调用走成员个人 key，不依赖 runner 声明的静态能力清单）
      const hit = t.labels.includes("task-package")
        ? online.find((r) => t.labels.filter((l) => l !== "task-package").every((l) => r.capabilities.includes(l)))
        : online.find((r) => t.labels.every((l) => r.capabilities.includes(l)));
      if (!hit) continue; // 无匹配挂起：保持 pending，等 runner 上线/声明能力
      pushTask(t, hit, deps);
      pushed++;
    }
  }
  return { pushed, leased, pending: [...tasks.values()].filter((x) => x.state === "pending").length };
}

// ---------- 循环节拍器（kernel 启动时灰度开才拉起） ----------
let loopTimer: ReturnType<typeof setInterval> | null = null;
/** 拉起派发循环；已在跑 → false（防重复 setInterval） */
export function startDispatchLoop(env: Env = process.env): boolean {
  if (loopTimer) return false;
  loopTimer = setInterval(() => {
    try { dispatchTick({ env }); } catch (e) { console.error("[dispatch] 派发循环一拍异常:", (e as Error)?.message ?? e); }
  }, dispatchIntervalMs(env));
  loopTimer.unref?.(); // 不阻止进程退出（同 hub 超时定时器口径）
  return true;
}
export function stopDispatchLoop(): void {
  if (loopTimer) { clearInterval(loopTimer); loopTimer = null; }
}

// ---------- 看板数据（GET /dispatch/queue） ----------
export interface QueueSnapshot {
  generatedAt: string;
  counts: Record<DispatchState, number>;
  activeCount: number;
  entries: (DispatchTask & { key: string })[];
}

export function queueSnapshot(): QueueSnapshot {
  const counts: Record<DispatchState, number> = { pending: 0, dispatched: 0, running: 0, done: 0, failed: 0, expired: 0 };
  for (const t of tasks.values()) counts[t.state]++;
  const entries = [...tasks.values()]
    .map((t) => ({ ...t, key: `${t.ticketId}:${t.stage}` }))
    .sort((a, b) => {
      const aa = isActiveState(a.state) ? 0 : 1;
      const bb = isActiveState(b.state) ? 0 : 1;
      return aa !== bb ? aa - bb : aa === 0 ? a.createdAt - b.createdAt : b.updatedAt - a.updatedAt;
    });
  return {
    generatedAt: new Date().toISOString(),
    counts,
    activeCount: counts.pending + counts.dispatched + counts.running,
    entries,
  };
}

// ---------- 重派（POST /dispatch/requeue：终态 → pending，预算重置） ----------
export function requeueDispatch(ticketId: string, opts: { now?: number } = {}): DispatchTask {
  const id = String(ticketId ?? "").trim();
  if (!id) throw new DispatchError("unknown-task", "缺少 ticketId");
  const latest = [...tasks.values()].filter((t) => t.ticketId === id).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (!latest) throw new DispatchError("unknown-task", `工单 ${id} 无派发记录——请先 POST /dispatch/enqueue`);
  if (isActiveState(latest.state)) {
    throw new DispatchError("in-flight", `工单 ${id} 派发在途（${latest.state}${latest.holder ? `，持有者 ${latest.holder}` : ""}）——无需重派`);
  }
  // 终态 → 重新入队：预算重置（人工重派 = 新预算；同票同阶段此时无在途锁可占——终态已释放）
  latest.state = "pending";
  latest.attempts = 0;
  latest.holder = undefined;
  latest.matched = undefined;
  latest.callId = undefined;
  latest.result = undefined;
  latest.lastError = undefined;
  latest.updatedAt = opts.now ?? Date.now();
  activeByKey.set(`${latest.ticketId}:${latest.stage}`, latest.id);
  return latest;
}
