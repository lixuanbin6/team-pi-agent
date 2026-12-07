// role-config.ts — 角色配置变更判定（纯函数，可单测）
//
// 背景：roles.json 的 mtime 一变就 dispose **全部**角色的会话——新增一个角色也会中止其他工单正在跑的
// developer 回合（disposeSession 对流式会话会先 abort）。触发时机还是「下一条企微消息到达」，防不胜防。
// 正确做法：按内容比对，只处理真正变更的角色；正在流式的会话不中止，标脏等空闲再重建。
import { createHash } from "node:crypto";

/** roles.json 两种形态都认：顶层扁平 {analyst:{…}} 或包了一层 {roles:{…}} */
export function extractRoles(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const o = raw as Record<string, unknown>;
  if (o.roles && typeof o.roles === "object" && !("displayName" in (o.roles as object))) return o.roles as Record<string, unknown>;
  return o;
}

/** 单个角色的内容哈希。键顺序无关：先按键排序再序列化。 */
export function roleHash(role: unknown): string {
  const stable = (v: unknown): unknown => Array.isArray(v) ? v.map(stable) : (v && typeof v === "object")
    ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])]))
    : v;
  return createHash("sha1").update(JSON.stringify(stable(role))).digest("hex").slice(0, 12);
}

/** 整份 roles.json → { 角色名: 哈希 } */
export function roleHashes(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, role] of Object.entries(extractRoles(raw))) out[name] = roleHash(role);
  return out;
}

export interface RoleConfigDiff {
  /** 内容变了的角色 */
  changed: string[];
  /** 新增的角色 */
  added: string[];
  /** 被删掉的角色 */
  removed: string[];
}

/** 对比两份配置，返回需要重建会话的角色（变更 + 新增 + 删除的并集去重由调用方决定） */
export function diffRoleConfig(prev: unknown, next: unknown): RoleConfigDiff {
  const a = roleHashes(prev), b = roleHashes(next);
  const changed: string[] = [], added: string[] = [], removed: string[] = [];
  for (const [name, h] of Object.entries(b)) {
    if (!(name in a)) added.push(name);
    else if (a[name] !== h) changed.push(name);
  }
  for (const name of Object.keys(a)) if (!(name in b)) removed.push(name);
  return { changed, added, removed };
}

/** 解析失败/非对象 → 视为「无变更」，不触发任何重建（fail-quiet：配置读不到不该把所有会话杀掉） */
export function safeDiffRoleConfig(prevRaw: string | null, nextRaw: string): RoleConfigDiff & { parsed: boolean } {
  try {
    const prev = prevRaw === null ? {} : JSON.parse(prevRaw);
    const next = JSON.parse(nextRaw);
    return { ...diffRoleConfig(prev, next), parsed: true };
  } catch {
    return { changed: [], added: [], removed: [], parsed: false };
  }
}
