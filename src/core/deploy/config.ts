// config.ts — 发布配置 v2（deploy.json）：连接 / 环境 / 项目 publish 块的通用模型（PLAN-DEPLOY-CONFIG-UI §1）
//
// 归属层：配置属于**规范包层**（与 workflow.json / roles.json 同目录、同一个 WF_ROOT），不进代码。
//   路径：$WF_ROOT/deploy.json（可用 TEAM_PI_DEPLOY_FILE 覆盖，单测/多实例用）
//
// ---------- schema 示例（JSON，v2） ----------
// {
//   // 发布后端接入点，可多条（第二团队另一个 Jenkins = 加一条连接，编排层零改动）。
//   // 凭据只落「引用」（credFile / env 变量名），真实 user/token 值只在凭据文件里（chmod 600）。
//   "connections": {
//     "jenkins-dev": {
//       "adapter": "jenkins",                      // 适配器注册名（= 适配器模块自注册的 name）
//       "options": { "url": "https://ci.example.com", "credFile": "~/.config/jenkins-dev.conf", "envParam": "env" }
//     }
//   },
//
//   // 业务环境（全项目共享，UI 配一次）：id 是业务语义（test/test2），**不是**适配器参数值——
//   // 翻译发生在项目 publish 块的 envParams（业务环境 id → 适配器参数值），适配器永远只见纯参数值。
//   "environments": [
//     { "id": "test",  "label": "测试环境" },
//     { "id": "test2", "label": "测试环境2" }
//   ],
//
//   // 回读轮询节奏（缺省 10s 一次、30min 超时）
//   "poll": { "intervalMs": 10000, "timeoutMs": 1800000 }
// }
//
// 项目级发布目标（projects/<ws>/workspace.json 的 publish 块，每项目三行，见 publish.ts）：
//   "publish": { "connection": "jenkins-dev", "target": "hlk-prestg_hlk-service-monitor",
//                "envParams": { "test": "prestg-hlk", "test2": "prestg2-hlk" }, "params": { "branch": "origin/main" } }
//
// 兼容：v1 的顶层 adapter/targets/options 键加载时**告警一次并忽略**（不炸、不迁移——迁移由 owner 负责）。
// 纪律：本文件是**编排层**，零平台专名——`target` 的语义交给适配器解释；凭据值绝不进本 schema。
import { readFileSync, statSync, writeFileSync, renameSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { deployConfigFile } from "../paths";
import { listDeployAdapters } from "./adapter";
import type { DeployTarget } from "./adapter";

export interface DeployConnectionCfg {
  /** 适配器注册名（deploy.json 的 connections.<名>.adapter 按注册表查找） */
  adapter: string;
  /** 适配器专属选项（原样透传给适配器，编排层不解读）——只写凭据「引用」，绝不写真值 */
  options?: Record<string, unknown>;
}

export interface DeployEnvironmentCfg {
  id: string;
  label?: string;
  /** 该环境的附加参数（合并进 target.params，同名时环境覆盖目标） */
  params?: Record<string, string>;
}

export interface DeployPollCfg {
  intervalMs?: number;
  timeoutMs?: number;
}

/** v2 全局配置：连接 + 环境 + 轮询（旧 adapter/targets/options 顶层键已移除，加载时告警并忽略） */
export interface DeployConfig {
  connections?: Record<string, DeployConnectionCfg>;
  environments?: DeployEnvironmentCfg[];
  poll?: DeployPollCfg;
}

/** 项目级发布目标（projects/<ws>/workspace.json 的 publish 块）：
 *  引用一条连接 + 一个目标（job，语义由适配器解释）+ 业务环境→适配器参数值的翻译表。 */
export interface PublishBlock {
  /** 引用 deploy.json connections 的一个键名 */
  connection: string;
  /** 发布目标（首个适配器实现里 = 流水线/job 名），直传适配器 */
  target: string;
  /** 业务环境 id → 适配器参数值翻译表；键不要求在 environments 里（适配器参数值任意） */
  envParams?: Record<string, string>;
  /** 目标固定参数（分支/应用名……）原样合并进 target.params */
  params?: Record<string, string>;
}

export const DEFAULT_POLL_INTERVAL_MS = 10_000;
export const DEFAULT_POLL_TIMEOUT_MS = 30 * 60_000;

// mtime 缓存：advance/看板查询每次都来取配置，文件没改就不重读（与 core/workflow.ts 项目覆盖同款）。
const cfgCache = new Map<string, { mtimeMs: number; cfg: DeployConfig | null }>();

// v1 遗留键告警只发一次（每文件路径）：一个常驻内核进程会反复读配置，告警刷屏没有信息量。
const legacyWarned = new Set<string>();

/** 读配置：文件不存在 / 解析失败 → null（= 不启用发布编排，行为同现状）。
 *  坏 JSON 不抛错：发布编排是增强项，不能因为一个配置笔误把 deployed 闸门卡死；错误进 console 供排查。
 *  v1 兼容：含 adapter/targets/options 顶层键 → 告警一次（console.warn，不含配置内容）并忽略这些键。 */
export function loadDeployConfig(file: string = deployConfigFile()): DeployConfig | null {
  let mtimeMs: number;
  try { mtimeMs = statSync(file).mtimeMs; }
  catch { cfgCache.delete(file); return null; }
  const hit = cfgCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.cfg;
  let cfg: DeployConfig | null = null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const legacy = ["adapter", "targets", "options"].filter((k) => k in raw);
      if (legacy.length && !legacyWarned.has(file)) {
        legacyWarned.add(file);
        console.warn(`[deploy] ${file} 含 v1 遗留键（${legacy.join("/")}）——v2 只认 connections/environments/poll，已忽略不迁移（请改用新结构或做数据迁移）`);
      }
      for (const k of legacy) delete raw[k]; // 剥离后再当 v2 用：下游永远看不到旧键
      cfg = raw as DeployConfig;
    }
  } catch (e) {
    console.error(`[deploy] 配置解析失败，按未配置处理（不触发发布）${file}: ${(e as Error)?.message ?? e}`);
    cfg = null;
  }
  cfgCache.set(file, { mtimeMs, cfg });
  return cfg;
}

/** 原子写配置（tmp + rename，复刻 mcp-config 先例：写中途 kill 不留半截 JSON）+ 失效 mtime 缓存 */
export function saveDeployConfig(file: string, cfg: DeployConfig): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n");
  renameSync(tmp, file);
  cfgCache.delete(file); // 同毫秒连写两次 mtime 不变，显式失效比依赖 mtime 可靠
}

/** 单测用：清配置缓存（同一进程内改了文件、mtime 精度不足时手动失效） */
export function clearDeployConfigCache(): void { cfgCache.clear(); }

const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const asStr = (v: unknown): string => (typeof v === "string" ? v : "");
const strParams = (v: unknown): Record<string, string> | undefined => {
  if (!isPlainObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) if (typeof val === "string") out[k] = val;
  return Object.keys(out).length ? out : undefined;
};

/** PUT /deploy/config 的输入校验 + 规范化（纯函数，落盘前调用）：
 *  connections 键非空、adapter 必须已注册、options.url 非空；environments id 非空且唯一。
 *  返回规范化后的 v2 配置（可直接落盘）；不合法 → { ok:false, error } 人话。 */
export function validateDeployConfigInput(input: unknown): { ok: true; cfg: DeployConfig } | { ok: false; error: string } {
  if (!isPlainObj(input)) return { ok: false, error: "请求体必须是对象（含 connections/environments）" };
  const registered = listDeployAdapters();

  // ---- connections：键名非空 + adapter 已注册 + options.url 非空 ----
  const rawConns = input.connections;
  if (rawConns !== undefined && !isPlainObj(rawConns)) return { ok: false, error: "connections 必须是对象（键=连接名）" };
  const connections: Record<string, DeployConnectionCfg> = {};
  for (const [name, raw] of Object.entries(rawConns ?? {})) {
    const connName = name.trim();
    if (!connName) return { ok: false, error: "连接名不能为空串（connections 的键）" };
    if (!isPlainObj(raw)) return { ok: false, error: `连接 ${connName} 必须是对象（含 adapter/options）` };
    const adapter = asStr(raw.adapter).trim();
    if (!adapter) return { ok: false, error: `连接 ${connName} 缺 adapter（发布后端适配器注册名）` };
    if (!registered.includes(adapter)) return { ok: false, error: `连接 ${connName} 的适配器 ${adapter} 未注册（已注册：${registered.join("、") || "无"}）——检查名字或先实现该适配器` };
    if (raw.options !== undefined && !isPlainObj(raw.options)) return { ok: false, error: `连接 ${connName} 的 options 必须是对象` };
    const options: Record<string, unknown> = { ...(raw.options ?? {}) };
    if (!asStr(options.url).trim()) return { ok: false, error: `连接 ${connName} 的 options.url 不能为空（发布后端地址）` };
    options.url = asStr(options.url).trim(); // 规范化：落盘前去首尾空白
    connections[connName] = { adapter, ...(Object.keys(options).length ? { options } : {}) };
  }

  // ---- environments：id 非空 + 唯一（label 可选） ----
  const rawEnvs = input.environments;
  if (rawEnvs !== undefined && !Array.isArray(rawEnvs)) return { ok: false, error: "environments 必须是数组" };
  const environments: DeployEnvironmentCfg[] = [];
  const seen = new Set<string>();
  for (const raw of rawEnvs ?? []) {
    if (!isPlainObj(raw)) return { ok: false, error: "environments 每项必须是对象（含 id）" };
    const id = asStr(raw.id).trim();
    if (!id) return { ok: false, error: "环境 id 不能为空（environments 每项的 id）" };
    if (seen.has(id)) return { ok: false, error: `环境 id 重复：${id}（environments 的 id 必须唯一）` };
    seen.add(id);
    const label = asStr(raw.label).trim();
    environments.push({ id, ...(label ? { label } : {}), ...(strParams(raw.params) ? { params: strParams(raw.params)! } : {}) });
  }

  const cfg: DeployConfig = {
    ...(Object.keys(connections).length ? { connections } : {}),
    ...(environments.length ? { environments } : {}),
  };
  return { ok: true, cfg };
}

// ---------- 项目 publish 块（kernel 侧校验与解析；落盘读写见 publish.ts） ----------

/** publish 块形状校验（不查连接存在性——读盘时全局配置可能还没加载，存在性由 flow 运行时如实报）：
 *  connection/target 非空；envParams 键不要求在 environments 里（适配器参数值任意）；值必须全是字符串。 */
export function validatePublishShape(publish: unknown): { ok: true; block: PublishBlock } | { ok: false; error: string } {
  if (!isPlainObj(publish)) return { ok: false, error: "publish 必须是对象（含 connection/target）" };
  const connName = asStr(publish.connection).trim();
  if (!connName) return { ok: false, error: "publish.connection 不能为空（项目发布走哪条连接）" };
  const target = asStr(publish.target).trim();
  if (!target) return { ok: false, error: "publish.target 不能为空（发布目标/job 名）" };
  const envParams = strParams(publish.envParams);
  if (publish.envParams !== undefined && publish.envParams !== null && !isPlainObj(publish.envParams)) return { ok: false, error: "publish.envParams 必须是对象（业务环境 id → 适配器参数值）" };
  if (envParams && Object.values(envParams).some((v) => !v.trim())) return { ok: false, error: "publish.envParams 的参数值不能为空串" };
  const params = strParams(publish.params);
  if (publish.params !== undefined && publish.params !== null && !isPlainObj(publish.params)) return { ok: false, error: "publish.params 必须是对象（目标固定参数）" };
  return { ok: true, block: { connection: connName, target, ...(envParams ? { envParams } : {}), ...(params ? { params } : {}) } };
}

/** publish 块合法性（校验在 kernel：connection 必须存在于 connections、target 非空——前端校验只是体验）。 */
export function validatePublishBlock(cfg: DeployConfig | null, publish: unknown): { ok: true; block: PublishBlock } | { ok: false; error: string } {
  const v = validatePublishShape(publish);
  if (!v.ok) return v;
  const conn = cfg?.connections?.[v.block.connection];
  if (!conn) {
    const known = Object.keys(cfg?.connections ?? {}).join("、") || "无";
    return { ok: false, error: `发布连接 ${v.block.connection} 未在部署配置里定义（现有连接：${known}）——先在设置里保存连接，或修正 publish.connection` };
  }
  return v;
}

/** 解析发布目标（v2）：publish.target 直传；params 原样带出。无 target → null（该票不触发发布）。 */
export function resolvePublishTarget(publish: PublishBlock | null | undefined): DeployTarget | null {
  const id = String(publish?.target ?? "").trim();
  if (!id) return null;
  const params = { ...(publish?.params ?? {}) };
  return { id, ...(Object.keys(params).length ? { params } : {}) };
}

/** 业务环境 → 适配器参数值翻译（纯数据，编排层零专名）：envParams 有映射用映射值，
 *  没有映射回传原值（兼容 v1「环境 id 即参数值」的退化路径——翻译表缺失时行为不劣化）。 */
export function translateEnvForAdapter(publish: PublishBlock | null | undefined, environment?: string): string | undefined {
  const k = String(environment ?? "").trim();
  if (!k) return undefined;
  return String(publish?.envParams?.[k] ?? k);
}

/** 环境配置项（未配置 environments 或找不到 → undefined：环境只是弹窗选项与翻译键） */
export function environmentOf(cfg: DeployConfig | null, environment?: string): DeployEnvironmentCfg | undefined {
  if (!cfg || !environment || !Array.isArray(cfg.environments)) return undefined;
  return cfg.environments.find((e) => e && String(e.id) === String(environment));
}

/** 弹窗可选环境清单（无 environments = 空数组：UI 不弹环境选择，直接确认） */
export function deployEnvironments(cfg: DeployConfig | null): DeployEnvironmentCfg[] {
  if (!cfg || !Array.isArray(cfg.environments)) return [];
  return cfg.environments.filter((e) => e && String(e.id ?? "").trim()).map((e) => ({ ...e, id: String(e.id) }));
}

/** 环境合法性校验（路由层在 advance 前调，非法值挡在状态变更之前，避免「已 deployed 但发布参数是错的」）：
 *  未配置 environments = 不校验（配置方能自由扩展）；配置了就必须是清单里的 id。 */
export function validateDeployEnvironment(cfg: DeployConfig | null, environment?: string): { ok: true } | { ok: false; error: string } {
  const envs = deployEnvironments(cfg);
  const wanted = String(environment ?? "").trim();
  if (!envs.length || !wanted) return { ok: true };
  if (envs.some((e) => e.id === wanted)) return { ok: true };
  return { ok: false, error: `未知部署环境 ${wanted}（可用：${envs.map((e) => e.id).join("、")}）` };
}

/** 轮询参数（配置缺省兜底；非法值回落默认，不让配置笔误把轮询变成死循环） */
export function pollCfgOf(cfg: DeployConfig | null): { intervalMs: number; timeoutMs: number } {
  const iv = Number(cfg?.poll?.intervalMs ?? 0);
  const to = Number(cfg?.poll?.timeoutMs ?? 0);
  return {
    intervalMs: Number.isFinite(iv) && iv > 0 ? iv : DEFAULT_POLL_INTERVAL_MS,
    timeoutMs: Number.isFinite(to) && to > 0 ? to : DEFAULT_POLL_TIMEOUT_MS,
  };
}
