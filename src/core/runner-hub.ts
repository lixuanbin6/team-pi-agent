// runner-hub.ts — 模式 C：中心侧 runner 注册表（H1）+ 远程工具调用队列（H2）
// 架构依据：product/ARCH-HYBRID-2026-12-19.md v2（模式 C 定稿）+ docs/workflow/PLAN-HYBRID-IMPL.md。
// 职责：runner 注册（签发 token）/ 心跳（在线判定）/ 能力清单存储与查询 / 吊销 / 脱敏列表（看板）；
//   H2：待执行调用队列（enqueueForRunner 入队 → poll 分发 → result 回填 resolve，超时/离线 reject）。
// 队列语义：进程内存存储（瞬态——重启即丢，调用方拿超时错误可重试，不落盘）；
//   广播队列（按能力挂：任一声明该能力的在线 runner poll 均可取，单 runner 掉线不阻塞调用）；
//   分发即租约（leased 标记 + callId 归属 runner），result 校验归属防串台；租约 runner 离线 → 惰性 sweep reject。
// 心跳复用 poll：runner 侧无需单独 heartbeat 请求（poll 即心跳，lastSeen 在 poll 时刷新）。
// 存储语义对齐 auth.ts（operators.json）模式：WF_ROOT/runners.json，权限 600，token 明文落盘（中心是信任根）；
//   写入走 tmp+rename 原子替换（心跳高并发下不产生半截 JSON）。team key 在 auth.ts 同款 timing-safe 比对防计时侧信道。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { join, dirname } from "node:path";
import { WF_ROOT } from "./paths";

export const RUNNERS_FILE = join(WF_ROOT, "runners.json");
/** 单测/多实例可注入独立文件（env 在 paths.ts 加载期已回填，显式设置优先——同 deployConfigFile 模式） */
export const runnersFile = () => process.env.TEAM_PI_RUNNERS_FILE ?? RUNNERS_FILE;

/** runner 名合法形态：与 OPERATOR_NAME_RE 同构（字母数字开头，1-32 位字母数字-_；文件名/日志安全） */
export const RUNNER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

/** 心跳建议周期：路由在 heartbeat 响应里回给 runner（runner 侧按此节奏续约） */
export const HEARTBEAT_INTERVAL_MS = 30_000;
/** 在线判定窗口：lastSeen 距今 <90s（≈3 个心跳周期）视为在线；超窗即离线（不删除条目——重连后注册即复活） */
export const ONLINE_WINDOW_MS = 90_000;

/** 内存态 runner 信息。online 是派生字段：读取时按 lastSeen 计算，不落盘（落盘值跨重启必陈旧） */
export interface RunnerInfo {
  id: string;
  name: string;
  token: string;
  capabilities: string[];
  nets?: string[];
  lastSeen: number;
  online: boolean;
}

/** runners.json 落盘形态（不含 online 派生字段） */
interface StoredRunner {
  id: string;
  name: string;
  token: string;
  capabilities: string[];
  nets?: string[];
  lastSeen: number;
}

interface RunnerStore { runners: StoredRunner[] }

export interface HubOpts {
  /** poll 心跳携带的当前能力清单——与注册时 diff，变化即更新（身份复用不重注册也能跟上升级） */
  capabilities?: string[]; file?: string; now?: number }

// ---------- 存取（每次读写直读文件：心跳 30s×N 台的量级远不需要缓存；简单正确优先） ----------
function readStore(file: string): RunnerStore {
  if (!existsSync(file)) return { runners: [] };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<RunnerStore>;
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.runners)) return { runners: [] };
    const runners: StoredRunner[] = [];
    for (const r of raw.runners) {
      if (!r || typeof r.id !== "string" || typeof r.name !== "string" || typeof r.token !== "string") continue;
      if (!Array.isArray(r.capabilities) || typeof r.lastSeen !== "number") continue;
      runners.push({
        id: r.id, name: r.name, token: r.token, lastSeen: r.lastSeen,
        capabilities: r.capabilities.filter((c): c is string => typeof c === "string" && c.trim().length > 0),
        ...(Array.isArray(r.nets) && r.nets.length ? { nets: r.nets.filter((n): n is string => typeof n === "string" && n.trim().length > 0) } : {}),
      });
    }
    return { runners };
  } catch (e) {
    console.error(`[runner-hub] runners.json 解析失败，按空表处理: ${(e as Error)?.message ?? e}`);
    return { runners: [] };
  }
}

/** 原子写（tmp + rename 同目录替换）+ 600：半截文件/组可读两种事故都不发生 */
function writeStore(file: string, store: RunnerStore): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n");
  try { chmodSync(tmp, 0o600); } catch { /* chmod 失败不阻断（单用户机器上 umask 通常已收紧） */ }
  renameSync(tmp, file);
}

/** timing-safe token 摘要比对（同 auth.ts：防逐字节计时侧信道） */
const tokenDigest = (t: string) => createHash("sha256").update(t).digest();
function tokenMatches(a: string, b: string): boolean {
  return timingSafeEqual(tokenDigest(a), tokenDigest(b));
}

/** 能力清单归一：trim / 去空 / 去重，保序（工具名大小写敏感，不折大小写） */
function normalizeList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.map((x) => String(x).trim()).filter(Boolean))];
}

const isOnline = (r: StoredRunner, now: number) => now - r.lastSeen < ONLINE_WINDOW_MS;

// ---------- 注册（同名复注册 = 刷新能力 + 换 token，id 不变——看板/日志里的身份稳定） ----------
export function registerRunner(
  name: string,
  capabilities: string[],
  opts: HubOpts & { nets?: string[] } = {},
): { runnerId: string; token: string } {
  const nm = String(name ?? "").trim();
  if (!RUNNER_NAME_RE.test(nm)) throw new Error(`非法 runner 名 ${JSON.stringify(name)}（仅限字母数字-_，1-32 位，字母数字开头）`);
  const file = opts.file ?? runnersFile();
  const store = readStore(file);
  const caps = normalizeList(capabilities);
  const nets = normalizeList(opts.nets);
  const now = opts.now ?? Date.now();
  const existing = store.runners.find((r) => r.name === nm);
  if (existing) {
    existing.token = randomBytes(24).toString("hex"); // openssl rand -hex 24 同款
    existing.capabilities = caps;
    if (nets.length) existing.nets = nets; else delete existing.nets;
    existing.lastSeen = now; // 注册即视为一次心跳（代理上线立即可路由）
    writeStore(file, store);
    return { runnerId: existing.id, token: existing.token };
  }
  const runner: StoredRunner = {
    id: `r-${randomBytes(4).toString("hex")}`,
    name: nm,
    token: randomBytes(24).toString("hex"),
    capabilities: caps,
    ...(nets.length ? { nets } : {}),
    lastSeen: now,
  };
  store.runners.push(runner);
  writeStore(file, store);
  return { runnerId: runner.id, token: runner.token };
}

// ---------- 心跳：刷新 lastSeen（id+token 双校验；错 token 与未知 id 同一口径，不泄露存在性） ----------
export function heartbeatRunner(id: string, token: string, opts: HubOpts = {}): { ok: true; intervalMs: number } | { ok: false; error: string } {
  const file = opts.file ?? runnersFile();
  const store = readStore(file);
  const hit = store.runners.find((r) => r.id === String(id ?? ""));
  if (!hit || !tokenMatches(hit.token, String(token ?? ""))) {
    return { ok: false, error: "runner 未注册或 token 不匹配（重新 register 换取新 token）" };
  }
  hit.lastSeen = opts.now ?? Date.now();
  writeStore(file, store);
  return { ok: true, intervalMs: HEARTBEAT_INTERVAL_MS };
}

// ---------- 查询 ----------
/** 脱敏列表（看板/GET /runners）：不回 token；online 按 now 派生；按在线优先 + lastSeen 新→旧排 */
export function listRunners(opts: HubOpts = {}): Omit<RunnerInfo, "token">[] {
  const file = opts.file ?? runnersFile();
  const now = opts.now ?? Date.now();
  return readStore(file).runners
    .map((r) => ({
      id: r.id, name: r.name,
      capabilities: [...r.capabilities],
      ...(r.nets ? { nets: [...r.nets] } : {}),
      lastSeen: r.lastSeen,
      online: isOnline(r, now),
    }))
    .sort((a, b) => (a.online === b.online) ? b.lastSeen - a.lastSeen : (a.online ? -1 : 1));
}

/** 吊销：条目移除（token 随之失效；不存在 → false）。看板下线动作/人员离职用 */
export function revokeRunner(name: string, opts: HubOpts = {}): boolean {
  const file = opts.file ?? runnersFile();
  const store = readStore(file);
  const nm = String(name ?? "").trim();
  const before = store.runners.length;
  store.runners = store.runners.filter((r) => r.name !== nm);
  if (store.runners.length === before) return false;
  writeStore(file, store);
  return true;
}

/**
 * H1 路由消费点：在线且声明了某工具的 runner（多台命中取心跳最新的；离线条目不算数）。
 * 无在线 runner / 无人声明该能力 → null（拦截层据此返回结构化拒绝）。
 */
export function onlineRunnerFor(capability: string, opts: HubOpts = {}): { name: string; id: string } | null {
  const file = opts.file ?? runnersFile();
  const now = opts.now ?? Date.now();
  const cap = String(capability ?? "").trim();
  const hits = readStore(file).runners
    .filter((r) => isOnline(r, now) && r.capabilities.includes(cap))
    .sort((a, b) => b.lastSeen - a.lastSeen);
  return hits[0] ? { name: hits[0].name, id: hits[0].id } : null;
}

// ===== H2：远程工具调用队列（进程内存，瞬态；重启丢失 = 调用方拿超时错误，可重试） =====

/** 远程调用缺省超时：普通工具 120s（bash/mvn 类长命令由调用方显式带 timeoutMs 放宽，上限 900s） */
export const REMOTE_CALL_TIMEOUT_MS = 120_000;
export const REMOTE_CALL_TIMEOUT_MAX_MS = 900_000;
/** 每能力广播队列容量：超过即拒绝入队（防代理离线时云端堆积） */
export const REMOTE_QUEUE_CAPACITY = 8;
/** 单次 poll 分发批量上限（代理一次领走最多 N 个调用并行执行） */
export const POLL_BATCH_LIMIT = 4;

/** 远程调用回传结果（resultForRunner 的 resolve 值；ok:false 属执行失败，仍是「拿到结果」） */
export interface RemoteCallResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  truncated?: boolean;
}

/** 队列层结构化拒绝：code ∈ no-runner | queue-full | timeout | offline（拦截层据此生成模型可读文案） */
export class RemoteCallError extends Error {
  code: "no-runner" | "queue-full" | "timeout" | "offline";
  constructor(code: RemoteCallError["code"], message: string) {
    super(message);
    this.name = "RemoteCallError";
    this.code = code;
  }
}

export interface RemoteCallRequest {
  /** 可选：调用方指定幂等 id；缺省 hub 生成 c-<hex> */
  callId?: string;
  /** 归一工具名（bash/read/…；会话别名 safe_bash 由拦截层归一后再入队） */
  tool: string;
  args?: unknown;
  /** 缺省 120s；上限 900s（下限 1s 防误传 0/负数） */
  timeoutMs?: number;
  /**
   * 可选：钉定承接 runner（模式 C 项目归属路由——「本项目的执行节点」）。
   * 入队校验：该 runner 必须在线且声明该能力（否则结构化拒绝，不进队列干等超时）；
   * poll 时只有该 runner 可领（其他 runner 跳过并放回队列，FIFO 不变）。
   */
  pinnedRunnerId?: string;
}

interface PendingCall extends RemoteCallRequest {
  callId: string;
  timeoutMs: number;
  enqueuedAt: number;
  state: "queued" | "leased";
  leasedTo?: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (r: RemoteCallResult) => void;
  reject: (e: RemoteCallError) => void;
}

const pendingCalls = new Map<string, PendingCall>();
const capabilityQueues = new Map<string, string[]>(); // capability → FIFO callIds（只含 queued 态）

/** 单测重置：清空全部内存队列（reject 在途调用，防 bun test 挂起） */
export function __resetRunnerQueueForTest(): void {
  for (const [callId, p] of pendingCalls) {
    clearTimeout(p.timer);
    p.reject(new RemoteCallError("offline", "队列已重置（测试）"));
    void callId;
  }
  pendingCalls.clear();
  capabilityQueues.clear();
}

/** callId 缺省生成（与 runner id 同款 hex 风格） */
const genCallId = () => `c-${randomBytes(6).toString("hex")}`;

/** 结算：从内存三处（pending 表/能力队列/定时器）摘除后回传调用方 */
function detach(callId: string, p: PendingCall): void {
  clearTimeout(p.timer);
  pendingCalls.delete(callId);
  const q = capabilityQueues.get(p.tool);
  if (q) {
    const i = q.indexOf(callId);
    if (i >= 0) q.splice(i, 1);
  }
}

function resolveCall(callId: string, p: PendingCall, r: RemoteCallResult): void {
  detach(callId, p);
  p.resolve(r);
}

function rejectCall(callId: string, p: PendingCall, code: RemoteCallError["code"], message: string): void {
  detach(callId, p);
  p.reject(new RemoteCallError(code, message));
}

/**
 * 惰性 sweep：租约 runner 已离线（超 ONLINE_WINDOW 或被吊销）的在途调用 → reject offline。
 * 在 poll（=心跳）与 enqueue 时触发——纯内存 O(n)，n≤百级无压力；无人活动时由各自超时定时器兜底。
 */
function sweepOfflineLeases(now: number, file: string): void {
  if (pendingCalls.size === 0) return;
  const store = readStore(file);
  for (const [callId, p] of pendingCalls) {
    if (p.state === "leased" && p.leasedTo) {
      const r = store.runners.find((x) => x.id === p.leasedTo);
      if (!r || !isOnline(r, now)) {
        rejectCall(callId, p, "offline", `远程调用 ${callId}（${p.tool}）的承接 runner 已离线，调用被回收——代理恢复上线后可重试`);
      }
      continue;
    }
    // 钉定调用的 queued 态也 sweep：归属 runner 已离线 → 立即回收（不等到 timeout 才告知模型）
    if (p.state === "queued" && p.pinnedRunnerId) {
      const r = store.runners.find((x) => x.id === p.pinnedRunnerId);
      if (!r || !isOnline(r, now)) {
        rejectCall(callId, p, "offline", `远程调用 ${callId}（${p.tool}）钉定的 runner（${p.pinnedRunnerId}）已离线，调用被回收——代理恢复上线后可重试`);
      }
    }
  }
}

const clampTimeout = (ms: number | undefined) =>
  Math.min(Math.max(Math.round(ms ?? REMOTE_CALL_TIMEOUT_MS), 1_000), REMOTE_CALL_TIMEOUT_MAX_MS);

/**
 * H2 核心：入队一个待本机执行的调用，返回 Promise（resolve=result 回传 / reject=超时|离线|队列满|无 runner）。
 * 广播语义：挂到「工具名」对应的队列，任一声明该能力的在线 runner poll 均可取——单 runner 掉线不阻塞调用。
 * 阻塞语义对齐工具调用本身：调用方（agent 循环）await 本 Promise 直到结果或超时。
 */
export function enqueueForRunner(
  call: RemoteCallRequest,
  opts: HubOpts = {},
): Promise<RemoteCallResult> {
  const file = opts.file ?? runnersFile();
  const tool = String(call.tool ?? "").trim();
  if (!tool) return Promise.reject(new RemoteCallError("no-runner", "缺少工具名，无法入队"));
  const pinnedId = String(call.pinnedRunnerId ?? "").trim();
  if (pinnedId) {
    // 钉定语义：承接节点固定为该 runner（项目归属路由）。入队即校验在线 + 声明能力——
    // 否则结构化拒绝（不进队列干等 timeout；能力未声明意味着 poll 永远领不走）。
    const r = readStore(file).runners.find((x) => x.id === pinnedId);
    const now = opts.now ?? Date.now();
    if (!r || !isOnline(r, now)) {
      return Promise.reject(new RemoteCallError("no-runner", `钉定的 runner（${pinnedId}）当前离线或未注册——启动对应本机代理后重试`));
    }
    if (!r.capabilities.includes(tool)) {
      return Promise.reject(new RemoteCallError("no-runner", `钉定的 runner（${pinnedId}）未声明能力 ${tool}（代理能力清单不含该工具）`));
    }
  } else if (!onlineRunnerFor(tool, { file })) {
    return Promise.reject(new RemoteCallError("no-runner", `工具 ${tool} 当前无在线 runner 承接（启动本机代理后重试）`));
  }
  sweepOfflineLeases(Date.now(), file);
  const q = capabilityQueues.get(tool) ?? [];
  if (q.length >= REMOTE_QUEUE_CAPACITY) {
    return Promise.reject(new RemoteCallError("queue-full", `工具 ${tool} 的待执行队列已满（${REMOTE_QUEUE_CAPACITY}）——等待代理消化后重试`));
  }
  const callId = call.callId?.trim() || genCallId();
  if (pendingCalls.has(callId)) {
    return Promise.reject(new RemoteCallError("queue-full", `callId ${callId} 重复入队（在途未回传）——请换新 id 或等待回传`));
  }
  const timeoutMs = clampTimeout(call.timeoutMs);
  return new Promise<RemoteCallResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      rejectCall(callId, p, "timeout", `远程调用 ${callId}（${tool}）超时（${Math.round(timeoutMs / 1000)}s）未回传——代理可能离线或任务卡住，可重试`);
    }, timeoutMs);
    timer.unref?.(); // 不阻止进程退出（kernel 常驻无感；测试进程防挂起）
    const p: PendingCall = {
      callId, tool, args: call.args, timeoutMs,
      ...(pinnedId ? { pinnedRunnerId: pinnedId } : {}),
      enqueuedAt: Date.now(), state: "queued",
      timer, resolve, reject,
    };
    pendingCalls.set(callId, p);
    q.push(callId);
    capabilityQueues.set(tool, q);
  });
}

/**
 * poll 分发（= 心跳：lastSeen 刷新，runner 侧无需单独 heartbeat 请求）。
 * 按「该 runner 声明的能力」从各广播队列 FIFO 取调用，单次最多 POLL_BATCH_LIMIT 个；
 * 取到即租约（leasedTo 锁定），result 回传时校验归属。错 id/token 与 heartbeat 同口径（不泄露存在性）。
 */
export function pollForRunner(
  id: string,
  token: string,
  opts: HubOpts = {},
): { ok: false; error: string } | { ok: true; intervalMs: number; calls: { callId: string; tool: string; args: unknown }[] } {
  const file = opts.file ?? runnersFile();
  const now = opts.now ?? Date.now();
  const store = readStore(file);
  const hit = store.runners.find((r) => r.id === String(id ?? ""));
  if (!hit || !tokenMatches(hit.token, String(token ?? ""))) {
    return { ok: false, error: "runner 未注册或 token 不匹配（重新 register 换取新 token）" };
  }
  hit.lastSeen = now;
  // 心跳同步能力：客户端升级/装新工具后 capabilities 变化——身份复用（不重 register）时中心数据也能跟上。
  // diff 才写盘（每 30s 全量写无谓 IO）；队列按旧 capability 建的桶保留不动（能力移除后新任务自然路由不到）。
  const caps = Array.isArray(opts.capabilities) ? opts.capabilities.map(String) : null;
  if (caps && (caps.length !== hit.capabilities.length || caps.some((c, i) => c !== hit.capabilities[i]))) {
    hit.capabilities = caps;
  }
  writeStore(file, store);
  sweepOfflineLeases(now, file);
  const calls: { callId: string; tool: string; args: unknown }[] = [];
  for (const cap of hit.capabilities) {
    const q = capabilityQueues.get(cap);
    while (q?.length && calls.length < POLL_BATCH_LIMIT) {
      const cid = q.shift()!;
      const p = pendingCalls.get(cid);
      if (!p || p.state !== "queued") continue; // 已超时结算/重复条目防御
      if (p.pinnedRunnerId && p.pinnedRunnerId !== hit.id) {
        q.unshift(cid); // 钉定给他人的调用：放回队首（FIFO 不变），本 runner 不可领
        break;
      }
      p.state = "leased";
      p.leasedTo = hit.id;
      calls.push({ callId: p.callId, tool: p.tool, args: p.args });
    }
    if (calls.length >= POLL_BATCH_LIMIT) break;
  }
  return { ok: true, intervalMs: HEARTBEAT_INTERVAL_MS, calls };
}

/**
 * result 回填：resolve 对应 enqueue 的 Promise（ok:false 也 resolve——执行失败是「拿到结果」）。
 * 校验：callId 必须在途且租约归属该 runner（防串台/防伪造）；未知 callId → 404 口径（超时/重启丢失）。
 */
export function resultForRunner(
  id: string,
  token: string,
  callId: string,
  result: RemoteCallResult,
  opts: HubOpts = {},
): { ok: true } | { ok: false; error: string; status: 401 | 403 | 404 } {
  const file = opts.file ?? runnersFile();
  const now = opts.now ?? Date.now();
  const store = readStore(file);
  const hit = store.runners.find((r) => r.id === String(id ?? ""));
  if (!hit || !tokenMatches(hit.token, String(token ?? ""))) {
    return { ok: false, error: "runner 未注册或 token 不匹配（重新 register 换取新 token）", status: 401 };
  }
  hit.lastSeen = now; // 回传也是一次心跳（顺带续约，代理断连前最后一把刷在线）
  writeStore(file, store);
  const cid = String(callId ?? "").trim();
  const p = pendingCalls.get(cid);
  if (!p) return { ok: false, error: `未知 callId ${cid}（已超时/已回传/中心重启丢失）`, status: 404 };
  if (p.leasedTo !== hit.id) return { ok: false, error: `callId ${cid} 不属于该 runner（租约归属校验失败）`, status: 403 };
  resolveCall(cid, p, {
    ok: result.ok === true,
    ...(result.result !== undefined ? { result: result.result } : {}),
    ...(typeof result.error === "string" ? { error: result.error } : {}),
    ...(result.truncated === true ? { truncated: true } : {}),
  });
  return { ok: true };
}

/**
 * H4 派发器消费点：在途调用的租约快照（只读；未知/已结算 callId → null）。
 * dispatchTick 用它判定 dispatched→running 与实际持有者（leasedTo → runner 名）。
 */
export function remoteCallStatus(callId: string): { state: "queued" | "leased"; leasedTo?: string } | null {
  const p = pendingCalls.get(String(callId ?? "").trim());
  if (!p) return null;
  return p.state === "leased" && p.leasedTo ? { state: "leased", leasedTo: p.leasedTo } : { state: "queued" };
}

/**
 * 按 id 查 runner 在线状态（模式 C 项目归属路由消费点：guard 用它做钉定前置校验）。
 * 未知 id → null；返回不含 token（脱敏口径同 listRunners）。
 */
export function runnerOnlineById(
  id: string,
  opts: HubOpts = {},
): { id: string; name: string; capabilities: string[]; online: boolean } | null {
  const file = opts.file ?? runnersFile();
  const now = opts.now ?? Date.now();
  const r = readStore(file).runners.find((x) => x.id === String(id ?? ""));
  return r ? { id: r.id, name: r.name, capabilities: [...r.capabilities], online: isOnline(r, now) } : null;
}

// ---------- 灰度开关（同 dispatch.ts dispatchEnabled 模式）：默认关 = 全部既有部署零行为变化 ----------
// 云端中心部署时设 TEAM_PI_RUNNER_ROUTE=1 启用「本机工具路由拦截 + 远程下发」（H2）；本机 kernel 不开则
// exec:"runner" 声明只是元数据（展示/审计可见），bash/read 等照常本地执行——本机本来就是工具生态长着的地方，不能拦自己。
export function runnerRouteEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return ["1", "true", "on", "yes"].includes(String(env.TEAM_PI_RUNNER_ROUTE ?? "").trim().toLowerCase());
}
