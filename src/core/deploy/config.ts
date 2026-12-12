// config.ts — 发布配置（deploy.json）：适配器启用、目标映射、环境选项、适配器专属选项（G-1 部署编排 v1）
//
// 归属层：配置属于**规范包层**（与 workflow.json / roles.json 同目录、同一个 WF_ROOT），不进代码。
//   路径：$WF_ROOT/deploy.json（可用 TEAM_PI_DEPLOY_FILE 覆盖，单测/多实例用）
//   根目录与 workflow.json / roles.json 完全一致——团队换环境时只改规范包，不重新编译 kernel。
//
// ---------- schema 示例（JSON） ----------
// {
//   // 启用的适配器名（= 适配器模块末尾自注册的 name）；缺失 / 空串 / 文件不存在 = 不启用发布编排
//   // （工单闸门通过即完成，走现状）。首个内置实现的注册名与其凭据解析规则见 jenkins.ts 顶部注释。
//   "adapter": "<注册名>",
//
//   // 弹窗里人工选的部署环境（deployed 闸门确认时选）；id 会原样交给适配器
//   "environments": [
//     { "id": "prestg",  "label": "测试环境" },
//     { "id": "prestg2", "label": "测试环境2", "params": { "cluster": "c2" } }
//   ],
//
//   // 工单 project → 发布目标映射；"*" 是兜底（无匹配时用）。值可以是对象，也可以是字符串（= target 简写）
//   "targets": {
//     "app-backend":  { "target": "app-backend-prestg", "params": { "branch": "origin/main" } },
//     "app-frontend": { "target": "app-frontend-prestg" },
//     "*":            { "target": "app-backend-prestg" }
//   },
//
//   // 适配器专属选项（原样透传给适配器，编排层不解读）——凭据本身不写这里，只写「引用」：
//   // 首个内置适配器认：url / envParam（环境参数名，默认 env）/ credFile（凭据文件路径）/
//   //                 urlEnv/userEnv/tokenEnv（环境变量名）/ queueWaitMs（等目标分配标识的窗口时间）
//   "options": { "url": "https://ci.example.com", "envParam": "env" },
//
//   // 回读轮询节奏（缺省 10s 一次、30min 超时）
//   "poll": { "intervalMs": 10000, "timeoutMs": 1800000 }
// }
//
// 纪律：本文件是**编排层**，零平台专名——`target` 的语义交给适配器解释（首个实现里 = 流水线/job 名）；
// 「凭据引用」而非凭据值落在这里，真实用户/令牌由适配器从环境变量或凭据文件读取（见 jenkins.ts）。
import { readFileSync, statSync } from "node:fs";
import { deployConfigFile } from "../paths";
import type { DeployTarget } from "./adapter";

export interface DeployEnvironmentCfg {
  id: string;
  label?: string;
  /** 该环境的附加参数（合并进 target.params，同名时环境覆盖目标） */
  params?: Record<string, string>;
}

export interface DeployTargetCfg {
  target: string;
  params?: Record<string, string>;
}

export interface DeployPollCfg {
  intervalMs?: number;
  timeoutMs?: number;
}

export interface DeployConfig {
  adapter?: string;
  environments?: DeployEnvironmentCfg[];
  targets?: Record<string, DeployTargetCfg | string>;
  options?: Record<string, unknown>;
  poll?: DeployPollCfg;
}

export const DEFAULT_POLL_INTERVAL_MS = 10_000;
export const DEFAULT_POLL_TIMEOUT_MS = 30 * 60_000;

// mtime 缓存：advance/看板查询每次都来取配置，文件没改就不重读（与 core/workflow.ts 项目覆盖同款）。
const cfgCache = new Map<string, { mtimeMs: number; cfg: DeployConfig | null }>();

/** 读配置：文件不存在 / 解析失败 / adapter 为空 → null（= 不启用发布编排，行为同现状）。
 *  坏 JSON 不抛错：发布编排是增强项，不能因为一个配置笔误把 deployed 闸门卡死；错误进 console 供排查。 */
export function loadDeployConfig(file: string = deployConfigFile()): DeployConfig | null {
  let mtimeMs: number;
  try { mtimeMs = statSync(file).mtimeMs; }
  catch { cfgCache.delete(file); return null; }
  const hit = cfgCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.cfg;
  let cfg: DeployConfig | null = null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    cfg = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as DeployConfig) : null;
  } catch (e) {
    console.error(`[deploy] 配置解析失败，按未配置处理（不触发发布）${file}: ${(e as Error)?.message ?? e}`);
    cfg = null;
  }
  if (cfg && !String(cfg.adapter ?? "").trim()) cfg = null; // 没写 adapter = 未启用
  cfgCache.set(file, { mtimeMs, cfg });
  return cfg;
}

/** 单测用：清配置缓存（同一进程内改了文件、mtime 精度不足时手动失效） */
export function clearDeployConfigCache(): void { cfgCache.clear(); }

const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** 解析工单的发布目标：targets[project] → targets["*"] → null（未配置 = 该票不触发发布）。
 *  params 合并顺序：目标固定参数 ← 环境参数（环境覆盖目标，弹窗选择优先级高于配置缺省）。 */
export function resolveDeployTarget(cfg: DeployConfig | null, project?: string, environment?: string): DeployTarget | null {
  if (!cfg) return null;
  const targets = isPlainObj(cfg.targets) ? cfg.targets : {};
  const raw = (project && (targets as Record<string, DeployTargetCfg | string>)[project]) || (targets as Record<string, DeployTargetCfg | string>)["*"];
  const tcfg: DeployTargetCfg | null = typeof raw === "string" ? { target: raw } : isPlainObj(raw) ? (raw as DeployTargetCfg) : null;
  const id = String(tcfg?.target ?? "").trim();
  if (!id) return null;
  const env = environmentOf(cfg, environment);
  const params: Record<string, string> = { ...(tcfg?.params ?? {}), ...(env?.params ?? {}) };
  return { id, ...(Object.keys(params).length ? { params } : {}) };
}

/** 环境配置项（未配置 environments 或找不到 → undefined：环境只是可选的额外参数来源） */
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
 *  未配置 environments = 不校验（v1 允许自定义串，配置方能自由扩展）；配置了就必须是清单里的 id。 */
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
