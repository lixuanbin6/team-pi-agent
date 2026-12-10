// inline-extensions.test.ts — 会话级 inline extension 工厂（自 core/agent.ts runRole 内联拆出的 inline-extensions.ts 针对性单测）
// 三个 tool_call 拦截器：ask-gate（工具级 ask 闸）/ read-dedup（read 去重）/ dbx-guard（DBX 防线）。
// 用假 pi 捕获 tool_call 处理器直调；ask-gate 经 pendingAsks 表人工应答（不触发 90s 真定时器）。
import { describe, expect, test, afterAll } from "bun:test";
import { askGateExtension, readDedupExtension, dbxGuardExtension, nacosGuardExtension, nacosGuardForRole } from "./inline-extensions";
import { pendingAsks } from "./ask-gate";
import { listeners } from "./bus";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DbxPolicy } from "../security";

/** 假 pi：捕获 pi.on(tool_call, handler) 注册的处理器 */
function captureHandler(ext: { factory: (pi: any) => void }): (event: any) => any {
  let handler: (event: any) => any = () => undefined;
  ext.factory({ on: (_ev: string, h: (event: any) => any) => { handler = h; } });
  return handler;
}

// SSE 帧捕获（ask-gate 会发 ask new 帧）
const frames: any[] = [];
const listener = (data: string) => { frames.push(JSON.parse(data.slice("data: ".length))); };
listeners.add(listener);
afterAll(() => { listeners.delete(listener); });

describe("readDedupExtension（read 去重守卫）", () => {
  const readDedup = captureHandler(readDedupExtension());
  test("非 read 工具 / 非文档路径 → 不拦", () => {
    expect(readDedup({ toolName: "bash", input: { command: "ls docs/" } })).toBeUndefined();
    expect(readDedup({ toolName: "read", input: { path: "src/core/agent.ts" } })).toBeUndefined(); // 源码不在守卫名单
  });
  test("文档路径首次 read 放行、二次同路径 block（告知已读过）", () => {
    expect(readDedup({ toolName: "read", input: { path: "docs/PLAN-v12.md" } })).toBeUndefined();
    const second = readDedup({ toolName: "read", input: { path: "docs/PLAN-v12.md" } }) as any;
    expect(second?.block).toBe(true);
    expect(second.reason).toContain("docs/PLAN-v12.md");
    expect(second.reason).toContain("已读过");
  });
  test("路径规范化：./ 前缀与反斜杠视为同一路径", () => {
    const h = captureHandler(readDedupExtension());
    expect(h({ toolName: "read", input: { path: "docs/SKILL-规范.md" } })).toBeUndefined();
    const again = h({ toolName: "read", input: { path: "./docs\\SKILL-规范.md" } }) as any;
    expect(again?.block).toBe(true); // .\\ 变体命中同一规范化路径
  });
  test("SKILL.md 结尾路径纳入守卫", () => {
    const h = captureHandler(readDedupExtension());
    expect(h({ toolName: "read", input: { path: "skills/x/SKILL.md" } })).toBeUndefined();
    expect((h({ toolName: "read", input: { path: "skills/x/SKILL.md" } }) as any)?.block).toBe(true);
  });
});

describe("askGateExtension（工具级 ask 闸门）", () => {
  const ext = askGateExtension("TKT-9:developer", new Set(["dbx_execute_query", "write_file"]));
  const handler = captureHandler(ext);

  async function settle(p: Promise<any>) { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); return p; }

  test("非 ask 名单工具 → 不弹卡直接放行", async () => {
    expect(await handler({ toolName: "read", input: { path: "docs/a.md" } })).toBeUndefined();
  });
  test("名单工具 → 推 ask new 帧 + 落 pendingAsks（C2：带参数摘要与到期时间戳）", async () => {
    frames.length = 0;
    const p = handler({ toolName: "dbx_execute_query", input: { sql: "SELECT 1", connection_name: "test-db" } });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    const f = frames.find((x) => x.type === "ask" && x.event === "new");
    expect(f.key).toBe("TKT-9:developer");
    expect(f.question).toBe("放行工具调用 dbx_execute_query？");
    expect(f.options).toEqual(["允许", "拒绝"]);
    expect(f.detail).toContain("SELECT 1");
    expect(f.expiresAt).toBeGreaterThan(Date.now());
    const entry = pendingAsks.get(f.id)!;
    entry.resolve("允许");
    clearTimeout(entry.timer);
    expect(await p).toBeUndefined(); // 允许 → 不 block
    pendingAsks.delete(f.id);
  });
  test("用户拒绝 → block 且文案要求改文字说明、不重试", async () => {
    frames.length = 0;
    const p = handler({ toolName: "write_file", input: { path: "x" } });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    const f = frames.find((x) => x.type === "ask" && x.event === "new");
    const entry = pendingAsks.get(f.id)!;
    entry.resolve("拒绝");
    clearTimeout(entry.timer);
    const r = await p;
    expect(r.block).toBe(true);
    expect(r.reason).toContain("用户拒绝");
    pendingAsks.delete(f.id);
  });
});

describe("dbxGuardExtension（DBX 防线，判定在 security.ts）", () => {
  const policy: DbxPolicy = { readOnlySql: true, denyConnections: ["prod"] };
  const handler = captureHandler(dbxGuardExtension(policy));
  test("非 dbx_ 工具 → 不拦", () => {
    expect(handler({ toolName: "read", input: {} })).toBeUndefined();
  });
  test("白名单外的 dbx_ 工具 → block（ROLE_BOUNDARY 前缀）", () => {
    const r = handler({ toolName: "dbx_drop_table", input: {} }) as any;
    expect(r.block).toBe(true);
    expect(r.reason.startsWith("ROLE_BOUNDARY:")).toBe(true);
  });
  test("写 SQL → block（execute_query 在白名单但写形态被 SQL 防线拦）", () => {
    const r = handler({ toolName: "dbx_execute_query", input: { sql: "DELETE FROM t WHERE id=1", connection_name: "test-db" } }) as any;
    expect(r?.block).toBe(true);
    expect(r.reason).toContain("ROLE_BOUNDARY:");
  });
  test("只读 SELECT + 测试库连接名 → 放行", () => {
    expect(handler({ toolName: "dbx_execute_query", input: { sql: "SELECT * FROM t LIMIT 1", connection_name: "test-db" } })).toBeUndefined();
  });
  test("denyConnections 配置下仅传 connection_id（不透明）→ 拒（要求 connection_name）", () => {
    const r = handler({ toolName: "dbx_execute_query", input: { sql: "SELECT 1", connection_id: "8f2c..." } }) as any;
    expect(r?.block).toBe(true);
    expect(r.reason).toContain("connection_name");
  });
});

describe("nacosGuardExtension（NACOS 防线 G1-C，判定在 security.ts）", () => {
  const handler = captureHandler(nacosGuardExtension());
  test("查询工具经 nacos_call 放行（只读类保持可用）", () => {
    expect(handler({ toolName: "nacos_call", input: { tool: "get_config", args: { namespace: "dev", dataId: "a.yml" } } })).toBeUndefined();
    expect(handler({ toolName: "nacos_call", input: { tool: "list_configs", args: { namespace: "dev" } } })).toBeUndefined();
    expect(handler({ toolName: "nacos_call", args: { tool: "list_namespaces" } })).toBeUndefined(); // args 形参也认
  });
  test("publish_config 经 nacos_call → block（ROLE_BOUNDARY + 只读防线）", () => {
    const r = handler({ toolName: "nacos_call", input: { tool: "publish_config", args: { namespace: "prod", dataId: "a.yml", content: "x" } } }) as any;
    expect(r?.block).toBe(true);
    expect(r.reason).toContain("ROLE_BOUNDARY:");
    expect(r.reason).toContain("publish_config");
  });
  test("未知工具名与缺参 fail-closed → block", () => {
    expect((handler({ toolName: "nacos_call", input: { tool: "restart_instance" } }) as any)?.block).toBe(true);
    expect((handler({ toolName: "nacos_call", input: {} }) as any)?.block).toBe(true);
  });
  test("非 nacos 工具与 nacos_list → 不拦", () => {
    expect(handler({ toolName: "bash", input: { command: "ls" } })).toBeUndefined();
    expect(handler({ toolName: "nacos_list", input: {} })).toBeUndefined();
  });
});

// 装配开关 + roles.json 全量对账：readOnly:true 是唯一角色标记；readOnly 角色的 nacos 写类不可达（挂 guard），
// 查询工具保持可用；非只读角色不装 guard（行为不变）。
describe("nacosGuardForRole（readOnly 角色装配开关）", () => {
  const rolesRaw = JSON.parse(readFileSync(join(import.meta.dir, "../../pi-workflows-bootstrap/roles.json"), "utf8"));
  const ROLES: Record<string, any> = rolesRaw.roles ?? rolesRaw;
  const toolNamesOf = (role: any) => (role.tools ?? []).map((x: any) => (typeof x === "string" ? x : x.name));

  test("readOnly 角色挂 nacos-guard、非只读角色不挂（developer/common-develop 行为不变）", () => {
    expect(nacosGuardForRole({ readOnly: true }).length).toBe(1);
    expect(nacosGuardForRole({ readOnly: false })).toEqual([]);
    expect(nacosGuardForRole({})).toEqual([]);
    expect(nacosGuardForRole(ROLES.analyst).length).toBe(1);
    expect(nacosGuardForRole(ROLES.developer)).toEqual([]);
    expect(nacosGuardForRole(ROLES["common-develop"])).toEqual([]);
  });

  test("全量对账：每个持 nacos_call 的角色——readOnly 挂 guard（写类不可达），非 readOnly 不拦（写类仍可用）", () => {
    const holders = Object.entries(ROLES).filter(([, r]) => toolNamesOf(r).includes("nacos_call")).map(([name]) => name);
    expect(holders.length).toBeGreaterThan(0); // 防呆：角色卡全改没了也要暴露出来
    for (const name of holders) {
      const role = ROLES[name];
      const expected = role.readOnly ? 1 : 0;
      expect(nacosGuardForRole(role).length).toBe(expected);
    }
    // 验收基准：analyst（readOnly:true 且持 nacos_call）——guard 在位 ⇒ publish_config 不可达、get_config 可用
    const guard = nacosGuardForRole(ROLES.analyst)[0];
    let h: (e: any) => any = () => undefined;
    guard.factory({ on: (_e: string, handler: (e: any) => any) => { h = handler; } });
    expect((h({ toolName: "nacos_call", input: { tool: "publish_config" } }) as any)?.block).toBe(true);
    expect(h({ toolName: "nacos_call", input: { tool: "get_config", args: {} } })).toBeUndefined();
  });
});
