import { describe, expect, test } from "bun:test";
import { diffRoleConfig, extractRoles, roleHash, roleHashes, safeDiffRoleConfig } from "./role-config";

const analyst = { displayName: "分析师", tools: ["read", "grep"], readOnly: true, model: "zai/glm-5.3-flash:low", systemPrompt: "只读分析" };
const developer = { displayName: "开发者", tools: ["read", "write", "bash"], readOnly: false, model: "zai/glm-5.3-flash:high", systemPrompt: "写代码" };

describe("roleHash：键顺序无关、内容相同即相同", () => {
  test("同一个角色两种键顺序 → 同哈希", () => {
    expect(roleHash({ a: 1, b: [1, { x: 1, y: 2 }] })).toBe(roleHash({ b: [1, { y: 2, x: 1 }], a: 1 }));
  });
  test("systemPrompt 改一个字 → 哈希不同", () => {
    expect(roleHash(analyst)).not.toBe(roleHash({ ...analyst, systemPrompt: `${analyst.systemPrompt}。` }));
  });
  test("数组顺序有关（工具白名单顺序变化视为变更，保守）", () => {
    expect(roleHash({ tools: ["read", "grep"] })).not.toBe(roleHash({ tools: ["grep", "read"] }));
  });
});

describe("extractRoles：扁平与 {roles:{}} 两种形态", () => {
  test("扁平", () => { expect(Object.keys(extractRoles({ analyst, developer }))).toEqual(["analyst", "developer"]); });
  test("包了一层 roles", () => { expect(Object.keys(extractRoles({ roles: { analyst } }))).toEqual(["analyst"]); });
  test("有个角色恰好叫 roles 时不会被误判为包装层", () => {
    expect(Object.keys(extractRoles({ roles: { displayName: "R", tools: [], model: "m", systemPrompt: "p", readOnly: true } }))).toEqual(["roles"]);
  });
  test("非对象 → 空", () => { expect(extractRoles(null)).toEqual({}); expect(extractRoles("x")).toEqual({}); });
});

describe("diffRoleConfig：只报真正变更的角色", () => {
  test("新增一个角色：只有 added，其他角色不在 changed 里——这正是线上被误伤的场景", () => {
    const d = diffRoleConfig({ analyst, developer }, { analyst, developer, ops: { displayName: "运维" } });
    expect(d).toEqual({ changed: [], added: ["ops"], removed: [] });
    expect(d.changed).not.toContain("developer"); // developer 正在跑的回合不该被中止
  });
  test("改 developer 的 systemPrompt：只有 developer 变更", () => {
    const d = diffRoleConfig({ analyst, developer }, { analyst, developer: { ...developer, systemPrompt: "改了" } });
    expect(d.changed).toEqual(["developer"]); expect(d.added).toEqual([]); expect(d.removed).toEqual([]);
  });
  test("删掉一个角色", () => {
    expect(diffRoleConfig({ analyst, developer }, { analyst }).removed).toEqual(["developer"]);
  });
  test("内容完全相同（只是文件被重写/mtime 变了）→ 无变更", () => {
    const d = diffRoleConfig({ analyst, developer }, JSON.parse(JSON.stringify({ developer, analyst })));
    expect(d).toEqual({ changed: [], added: [], removed: [] });
  });
});

describe("safeDiffRoleConfig：解析失败不触发重建", () => {
  test("prev 为 null（首次）→ 全部算 added", () => {
    const d = safeDiffRoleConfig(null, JSON.stringify({ analyst }));
    expect(d.parsed).toBe(true); expect(d.added).toEqual(["analyst"]);
  });
  test("next 是坏 JSON → parsed=false 且无变更（不能因为配置写坏就把所有会话杀掉）", () => {
    const d = safeDiffRoleConfig(JSON.stringify({ analyst }), "{ not json");
    expect(d.parsed).toBe(false); expect(d).toEqual({ changed: [], added: [], removed: [], parsed: false });
  });
});

describe("roleHashes", () => {
  test("每个角色一个哈希", () => {
    const h = roleHashes({ analyst, developer });
    expect(Object.keys(h)).toEqual(["analyst", "developer"]);
    expect(h.analyst).toMatch(/^[0-9a-f]{12}$/);
  });
});
