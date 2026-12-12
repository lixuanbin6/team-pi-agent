// mcp-roles.test.ts — PC-3（4.9 治理类钩子按角色启用）：连接器 roles 字段 + 装配按角色过滤 + 保存入口校验
// 目录隔离：PI_WORKFLOWS_ROOT 由 bunfig preload 指到临时目录（roles.json 最小夹具只含 explorer）；workspace.json 用独立 mkdtemp。
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connectorsForRole, listMcp, roleAllowsConnector, upsertMcp, type McpConnector } from "./mcp-config";

const fixture = (mcp: McpConnector[]): string => {
  const dir = mkdtempSync(join(tmpdir(), "team-pi-mcp-roles-"));
  const file = join(dir, "workspace.json");
  writeFileSync(file, JSON.stringify({ mcp }));
  return file;
};

describe("roleAllowsConnector（roles 空/缺省 = 全角色，向后兼容）", () => {
  test("缺省 roles → 所有角色生效", () => {
    expect(roleAllowsConnector({ name: "a", path: "/a.ts", enabled: true }, "developer")).toBe(true);
    expect(roleAllowsConnector({ name: "a", path: "/a.ts", enabled: true }, "wecom-绑定角色")).toBe(true);
  });
  test("空数组 = 全部生效", () => {
    expect(roleAllowsConnector({ name: "a", path: "/a.ts", enabled: true, roles: [] }, "developer")).toBe(true);
  });
  test("非空 roles → 只对清单内角色生效", () => {
    const c: McpConnector = { name: "guard", path: "/g.ts", enabled: true, roles: ["developer"] };
    expect(roleAllowsConnector(c, "developer")).toBe(true);
    expect(roleAllowsConnector(c, "reviewer")).toBe(false);
  });
  test("roles 引用已不在 roles.json 的旧角色 → 拒绝并 console.warn（角色名+连接器名，不静默）", () => {
    const c: McpConnector = { name: "legacy-hook", path: "/l.ts", enabled: true, roles: ["__deleted_role__"] };
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (m: unknown) => warns.push(String(m));
    try { expect(roleAllowsConnector(c, "explorer")).toBe(false); } finally { console.warn = orig; }
    expect(warns.join("\n")).toContain("legacy-hook");
    expect(warns.join("\n")).toContain("__deleted_role__");
  });
});

describe("connectorsForRole（runRole 装配过滤：enabled + 生效角色一次到位）", () => {
  const file = fixture([
    { name: "all-roles", path: "/all.ts", enabled: true }, // 缺省 → 全角色
    { name: "dev-only", path: "/dev.ts", enabled: true, roles: ["developer"] }, // 只 developer
    { name: "reviewer-only", path: "/rev.ts", enabled: true, roles: ["reviewer"] },
    { name: "off-toggle", path: "/x.ts", enabled: false }, // enabled=false 永不装配
  ]);

  test("带 roles 的连接器只对匹配角色装配", () => {
    expect(connectorsForRole(file, "developer").map((x) => x.name)).toEqual(["all-roles", "dev-only"]);
  });
  test("缺省条目对所有角色装配（reviewer 看到全角色条目 + 自己的条目）", () => {
    expect(connectorsForRole(file, "reviewer").map((x) => x.name)).toEqual(["all-roles", "reviewer-only"]);
  });
  test("频道（wecom:*）/ 定时任务（sched:*）会话按绑定角色走同一过滤，天然继承", () => {
    // channels.ts / scheduler 都经 runRole(tid, roleName) → 同一段 connectorsForRole(wFile, roleName)，无需单独配置
    const sched = fixture([{ name: "cron-guard", path: "/c.ts", enabled: true, roles: ["night-runner"] }]);
    expect(connectorsForRole(sched, "night-runner").map((x) => x.name)).toEqual(["cron-guard"]);
    expect(connectorsForRole(sched, "developer")).toEqual([]);
  });
});

describe("upsertMcp 保存入口接受并校验 roles（路由 POST /mcp/servers 原样透传 input）", () => {
  test("roles 合法 → 落盘；未知角色 → 报错拒绝", () => {
    const file = fixture([{ name: "cc", path: "/c.ts", enabled: true }]);
    const saved = upsertMcp(file, { name: "cc", roles: ["explorer"] }); // preload 夹具里存在的角色
    expect(saved.roles).toEqual(["explorer"]);
    expect(listMcp(file)[0].roles).toEqual(["explorer"]);
    expect(() => upsertMcp(file, { name: "cc", roles: ["__no_such_role__"] })).toThrow("未知角色");
    expect(listMcp(file)[0].roles).toEqual(["explorer"]); // 失败不落盘
  });

  test("空数组 = 全部生效 → 规范成缺省（不落 roles 字段）", () => {
    const file = fixture([{ name: "cc", path: "/c.ts", enabled: true, roles: ["explorer"] }]);
    upsertMcp(file, { name: "cc", roles: [] });
    const raw = JSON.parse(readFileSync(file, "utf8")).mcp[0];
    expect(raw.roles).toBeUndefined();
    expect(roleAllowsConnector(listMcp(file)[0], "anyone")).toBe(true);
  });

  test("未提交 roles 的部分更新不抹掉已有 roles（表单只动自己管的字段）", () => {
    const file = fixture([{ name: "cc", path: "/c.ts", enabled: true, roles: ["explorer"] }]);
    upsertMcp(file, { name: "cc", enabled: false });
    expect(listMcp(file)[0].roles).toEqual(["explorer"]);
  });
});
