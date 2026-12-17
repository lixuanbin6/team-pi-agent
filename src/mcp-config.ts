import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { isAbsolute, join as pathJoin } from "node:path";
import { maskSecret, isMaskedSecret } from "./wecom-secret";
import { WF_ROOT } from "./core/paths";

// PC-3（4.9 治理类钩子按角色启用）：连接器可选 roles（生效角色清单）——空/缺省 = 对全部角色生效（向后兼容）
export interface McpConnector { name: string; path: string; enabled: boolean; env?: string; testUrl?: string; envValues?: Record<string, string>; roles?: string[] }
type WorkspaceConfig = { mcp?: McpConnector[]; [key: string]: unknown };

// path 支持相对 pi-workflows 根（团队分发），绝对路径继续兼容
export const resolvePath = (wfRoot: string, p: string) => isAbsolute(p) ? p : pathJoin(wfRoot, p);

const read = (file: string): WorkspaceConfig => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } };
export const listMcp = (file: string): McpConnector[] => read(file).mcp ?? [];

// roles.json 真源（懒读，兼容 {roles:{…}} 包一层 / 平铺两种形态）；读不到 = 空表（校验 fail-closed）
const knownRoles = (): string[] => {
  try {
    const all = JSON.parse(readFileSync(pathJoin(WF_ROOT, "roles.json"), "utf8"));
    return Object.keys((all.roles ?? all) as Record<string, unknown>);
  } catch { return []; }
};

/** 连接器角色过滤（PC-3 4.9）：roles 空/缺省 = 全角色生效；非空 = 当前角色在清单内才装配。
 * 被过滤且 roles 引用了已不在 roles.json 的旧角色名 → console.warn 一行（角色名 + 连接器名）——
 * 否则角色改名/删除后连接器对所有现存角色静默失效，无人知道为什么加载不到。 */
export const roleAllowsConnector = (x: McpConnector, roleName: string): boolean => {
  if (!x.roles?.length || x.roles.includes(roleName)) return true;
  const stale = x.roles.filter((r) => !knownRoles().includes(r));
  if (stale.length) console.warn(`[mcp] 连接器 ${x.name} 的生效角色 ${stale.join("、")} 已不在 roles.json——对所有现存角色均不加载，请修正 roles 或删除该连接器`);
  return false;
};

/** 会话装配取用（runRole 的 additionalExtensionPaths）：enabled + 生效角色一次过滤到位。 */
export const connectorsForRole = (file: string, roleName: string): McpConnector[] =>
  listMcp(file).filter((x) => x.enabled && roleAllowsConnector(x, roleName));

export function toggleMcp(file: string, name: string, enabled: boolean): McpConnector {
  const config = read(file);
  const connector = config.mcp?.find((x) => x.name === name);
  if (!connector) throw new Error(`未知 MCP ${name}`);
  connector.enabled = enabled;
  atomicWrite(file, config);
  return connector;
}

const atomicWrite = (file: string, config: WorkspaceConfig): void => {
  // F2-6：临时文件 + rename 原子写——写中途 kill 不留半截 workspace.json（半截 JSON 会让所有读配置的路径全灭，直到手动修复）
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`);
  renameSync(tmp, file);
};

// ---------- G7 #3：MCP 安装 UI 化后端（表单增删改，终结手编 workspace.json） ----------
export interface McpUpsertInput { name: string; path?: string; testUrl?: string; enabled?: boolean; env?: string; envValues?: Record<string, string>; roles?: string[] }

/** 新增/更新一条连接器（按 name 合并）。envValues 合并语义对齐 H8-b：masked（***xxx）/空值不覆盖盘上真实值。
 * path 与 testUrl 至少其一；同名既存条目的其它字段保留（表单只提交自己管的字段）。返回合并后的连接器。 */
export function upsertMcp(file: string, input: McpUpsertInput): McpConnector {
  const name = String(input.name ?? "").trim();
  if (!name || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name)) throw new Error("name 必填（字母数字-_,≤64 位）");
  const config = read(file);
  config.mcp ??= [];
  const list = config.mcp!;
  const prev = list.find((x) => x.name === name);
  const next: McpConnector = prev ? { ...prev } : { name, path: "", enabled: true };
  if (input.path !== undefined) next.path = String(input.path).trim();
  if (input.testUrl !== undefined) next.testUrl = String(input.testUrl).trim() || undefined;
  if (input.env !== undefined) next.env = String(input.env).trim() || undefined;
  if (input.enabled !== undefined) next.enabled = Boolean(input.enabled);
  // PC-3（4.9）：生效角色可选清单——逐个校验存在于 roles.json；空数组 = 全部生效，规范成缺省（不落 roles 字段）
  if (input.roles !== undefined) {
    const roles = Array.isArray(input.roles) ? input.roles.map((r) => String(r).trim()).filter(Boolean) : [];
    const known = knownRoles();
    const unknown = roles.filter((r) => !known.includes(r));
    if (unknown.length) throw new Error(`未知角色 ${unknown.join("、")}（roles.json）——生效角色必须是已存在角色`);
    if (roles.length) next.roles = [...new Set(roles)];
    else delete next.roles;
  }
  if (!next.path && !next.testUrl) throw new Error(`连接器 ${name} 需 path（本地扩展）或 testUrl（HTTP MCP）至少其一`);
  // envValues 合并：masked/空 不覆盖；显式新明文覆盖；键级合并（只动提交过的键）
  if (input.envValues && typeof input.envValues === "object") {
    const merged: Record<string, string> = { ...(prev?.envValues ?? {}) };
    for (const [k, v] of Object.entries(input.envValues)) {
      const val = String(v ?? "");
      if (!val || isMaskedSecret(val)) continue; // 回显原样保存 = 未改动
      merged[k] = val;
    }
    if (Object.keys(merged).length) next.envValues = merged;
    else delete next.envValues;
  }
  if (prev) {
    Object.assign(prev, next);
    // 键级同步：Object.assign 不删目标侧多余键——规范化为缺省的 roles（空数组/显式清空）要从 prev 上槫掉
    if (input.roles !== undefined && !next.roles) delete prev.roles;
  }
  else list.push(next);
  atomicWrite(file, config);
  return next;
}

/** 删除一条连接器（不存在抛错）。 */
export function removeMcp(file: string, name: string): McpConnector {
  const config = read(file);
  const list = config.mcp ?? [];
  const i = list.findIndex((x) => x.name === name);
  if (i < 0) throw new Error(`未知 MCP ${name}`);
  const [hit] = list.splice(i, 1);
  atomicWrite(file, config);
  return hit;
}

/** GET 下发脱敏：envValues 值只回尾 4 位（对齐 H8 maskSecret）；env 变量名非敏感原样。 */
export function maskMcpForClient(c: McpConnector): Record<string, unknown> {
  const out: Record<string, unknown> = { ...c, masked: true };
  if (out.envValues && typeof out.envValues === "object") {
    out.envValues = Object.fromEntries(Object.entries(out.envValues as Record<string, string>).map(([k, v]) => [k, maskSecret(v)]));
  }
  return out;
}
