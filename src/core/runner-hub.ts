// runner-hub.ts — 模式 C H1：中心侧 runner 注册表（谁在线 / 能执行什么）
// 架构依据：product/ARCH-HYBRID-2026-12-19.md v2（模式 C 定稿）+ docs/workflow/PLAN-HYBRID-IMPL.md。
// 职责：runner 注册（签发 token）/ 心跳（在线判定）/ 能力清单存储与查询 / 吊销 / 脱敏列表（看板）。
// v1 只存与展示能力清单（工具名 + 可选网段）——路由消费仅在拦截层读「在线 runner 是否声明某工具」；
//   任务派发/远程工具下发协议属 H2，不在本模块。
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

export interface HubOpts { file?: string; now?: number }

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

// ---------- 灰度开关（同 dispatch.ts dispatchEnabled 模式）：默认关 = 全部既有部署零行为变化 ----------
// 云端中心部署时设 TEAM_PI_RUNNER_ROUTE=1 启用「本机工具路由拦截」；本机 kernel 不开则 exec:"runner" 声明
// 只是元数据（展示/审计可见），bash/read 等照常本地执行——本机本来就是工具生态长着的地方，不能拦自己。
export function runnerRouteEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return ["1", "true", "on", "yes"].includes(String(env.TEAM_PI_RUNNER_ROUTE ?? "").trim().toLowerCase());
}
