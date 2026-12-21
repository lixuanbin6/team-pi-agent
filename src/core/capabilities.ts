// capabilities.ts — G-T1 三方能力注册表：能力元数据的声明式加载（规范包层配置）
//
// 归属层：capabilities.json 与 workflow.json / roles.json 同目录（$WF_ROOT，规范包层），不进代码。
//   团队换环境 = 换规范包里的这份文件，不重新编译 kernel。
// 单源原则：roles.json 仍是「角色→能力授权」的唯一真源（本文件不复制授权关系）；
//   capabilities.json 只声明**能力元数据**：读写边界（boundary）/ 执行位置（exec，模式 C H1）/ 接缝归属（seam）/ 护栏说明（guard）/ 备注。
//   exec 是条目级可选字段："cloud"（缺省，向后兼容）| "runner"——声明该工具需要本机 runner 执行；
//   云端 kernel 按此拦截（无在线 runner → 结构化拒绝，替代 ENOENT 打转，见 inline-extensions runnerRouteGuard）。
//   两者按键名 join——管理面（GET /capabilities）负责拼出「能力×边界×授权角色×护栏」矩阵。
// kernel 消费元数据做展示与审计标注；拦截仍由既有 safe_bash / guard 负责——唯一例外是 exec:"runner"
//   的路由拦截（inline-extensions runnerRouteGuard）：灰度开关 TEAM_PI_RUNNER_ROUTE=1 才挂，默认不生效。
//
// ---------- schema 示例（JSON） ----------
// {
//   "dbx_execute_query": { "boundary": "read",   "seam": "dbx",   "guard": "只允许 SELECT/EXPLAIN；dbxGuard 扩展拦截", "note": "测试库查询" },
//   "tencent_docs_create": { "boundary": "write", "seam": "docs",  "guard": "写操作留审计" },
//   "run_jenkins_job": { "boundary": "side-effect", "seam": "deploy", "guard": "生产动作必须人工闸门确认" }
// }
//   boundary：read（只读）| write（写业务数据/文档）| side-effect（触发外部系统动作，如发布）
//   seam：适配器接缝归属（deploy / im / req-source / case-delivery / docs / dbx / mcp ...，五接缝清单见 product/ 文档）
//   另有顶层可选字段 `projectAliases`：{ "<项目名>": ["短名", ...] }——契约 consumers 短名标注的声明处
//   （消费端别名数据化：contract.ts 不再硬编码任何前缀规则，见产品原则 7 引擎与规范分离）
// 未在 capabilities.json 注册但被 roles.json 引用的能力：不算错误（历史能力渐进补注册），
//   但 GET /capabilities 会在矩阵里标 `registered:false`——这就是常态化的审计视角（谁没登记一眼可见）。
//
// 加载语义（对齐 workflow.ts 的 projWfCache 模式）：mtime 缓存，文件没动不重读；坏 JSON/未知结构告警并回落 null
// （null = 全部能力标未注册，不炸流水线——元数据缺失只影响展示，不影响拦截）。
import { statSync, existsSync } from "node:fs";
import { WF_ROOT } from "./paths";

export type CapabilityBoundary = "read" | "write" | "side-effect";

// 模式 C H1：工具执行位置声明——cloud（云端执行，缺省，向后兼容）| runner（需本机 runner，路由拦截见 inline-extensions runnerRouteGuard）
export type CapabilityExec = "cloud" | "runner";

export interface CapabilityMeta {
  boundary: CapabilityBoundary;
  exec?: CapabilityExec;
  seam?: string;
  guard?: string;
  note?: string;
}

export type CapabilityRegistry = Record<string, CapabilityMeta>;

const cache = new Map<string, { mtimeMs: number; cfg: CapabilityRegistry | null }>();

const BOUNDARIES: CapabilityBoundary[] = ["read", "write", "side-effect"];
const EXECS: CapabilityExec[] = ["cloud", "runner"];

function parse(raw: unknown): CapabilityRegistry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: CapabilityRegistry = {};
  let warned = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === "projectAliases") continue; // 顶层别名声明字段，由 loadProjectAliases 另取，不当能力条目
    if (!k.trim() || !v || typeof v !== "object" || Array.isArray(v)) { warned++; continue; }
    const o = v as Record<string, unknown>;
    const boundary = String(o.boundary ?? "").toLowerCase() as CapabilityBoundary;
    if (!BOUNDARIES.includes(boundary)) { warned++; continue; } // boundary 必填且合法，否则该条丢弃
    // exec 可选：缺省 = cloud（向后兼容，老 capabilities.json 零改动）；写了就必须是 cloud|runner，非法整条丢弃
    const execRaw = o.exec !== undefined ? String(o.exec).toLowerCase() : undefined;
    if (execRaw !== undefined && !EXECS.includes(execRaw as CapabilityExec)) { warned++; continue; }
    out[k.trim()] = {
      boundary,
      exec: execRaw as CapabilityExec | undefined,
      seam: o.seam ? String(o.seam) : undefined,
      guard: o.guard ? String(o.guard) : undefined,
      note: o.note ? String(o.note) : undefined,
    };
  }
  if (warned > 0) console.error(`[capabilities] ${warned} 条能力元数据不合法被丢弃（boundary 必须是 read|write|side-effect；exec 必须是 cloud|runner）`);
  return out;
}

/** 读能力注册表（mtime 缓存；文件缺失/坏 JSON → null = 全部视为未注册，不抛错） */
export function loadCapabilities(file?: string): CapabilityRegistry | null {
  const f = file ?? process.env.TEAM_PI_CAPABILITIES_FILE ?? joinSafe(WF_ROOT, "capabilities.json");
  if (!existsSync(f)) return null;
  let mtimeMs: number;
  try { mtimeMs = statSync(f).mtimeMs; } catch { return null; }
  const hit = cache.get(f);
  if (hit && hit.mtimeMs === mtimeMs) return hit.cfg;
  let cfg: CapabilityRegistry | null = null;
  try {
    cfg = parse(JSON.parse(require("node:fs").readFileSync(f, "utf8")));
  } catch (e) {
    cache.delete(f);
    console.error(`[capabilities] capabilities.json 解析失败，回落「全部未注册」: ${(e as Error)?.message ?? e}`);
    return null;
  }
  cache.set(f, { mtimeMs, cfg });
  return cfg;
}

/** 测试/多实例用：清缓存 */
export function resetCapabilitiesCache(): void { cache.clear(); }

/** 契约消费端别名（capabilities.json 顶层 `projectAliases`：{ "项目名": ["短名", ...] }）。
 * 未声明/文件缺失 → {}（只认同名）。IO 助手在解析契约注入时传入 contract.ts，引擎零硬编码规则。 */
export function loadProjectAliases(file?: string): Record<string, string[]> {
  const f = file ?? process.env.TEAM_PI_CAPABILITIES_FILE ?? joinSafe(WF_ROOT, "capabilities.json");
  if (!existsSync(f)) return {};
  try {
    const raw = JSON.parse(require("node:fs").readFileSync(f, "utf8")) as { projectAliases?: unknown };
    const pa = raw?.projectAliases;
    if (!pa || typeof pa !== "object" || Array.isArray(pa)) return {};
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(pa as Record<string, unknown>)) {
      const arr = [...new Set(Array.isArray(v) ? v.map((x) => String(x).toLowerCase().trim()).filter(Boolean) : [])];
      if (k.trim() && arr.length) out[k.trim().toLowerCase()] = arr;
    }
    return out;
  } catch { return {}; } // 坏文件静默空表——别名缺失只是匹配变严，不该炸契约链路
}

// join 用局部小函数避免为了一行 import 整个 node:path（保持本文件依赖面窄）
function joinSafe(a: string, b: string): string { return a.endsWith("/") ? a + b : `${a}/${b}`; }

/** 单个能力的注册查询（未注册 → undefined） */
export function capabilityMeta(name: string, reg: CapabilityRegistry | null = loadCapabilities()): CapabilityMeta | undefined {
  return reg?.[name];
}

/** 单个能力的执行位置（未注册/未声明 → "cloud"；模式 C 路由拦截以此为准） */
export function capabilityExec(name: string, reg: CapabilityRegistry | null = loadCapabilities()): CapabilityExec {
  return reg?.[name]?.exec ?? "cloud";
}

/** 声明为 exec:"runner" 的工具名清单（H1 展示/测试用；路由消费走 capabilityExec 单点查询） */
export function runnerDeclaredTools(reg: CapabilityRegistry | null = loadCapabilities()): string[] {
  return Object.entries(reg ?? {}).filter(([, m]) => m.exec === "runner").map(([k]) => k).sort();
}
