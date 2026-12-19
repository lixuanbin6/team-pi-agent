// inline-extensions.test.ts — 会话级 inline extension 工厂（自 core/agent.ts runRole 内联拆出的 inline-extensions.ts 针对性单测）
// 三个 tool_call 拦截器：ask-gate（工具级 ask 闸）/ read-dedup（read 去重）/ dbx-guard（DBX 防线）。
// 用假 pi 捕获 tool_call 处理器直调；ask-gate 经 pendingAsks 表人工应答（不触发 90s 真定时器）。
import { describe, expect, test, afterAll } from "bun:test";
import { askGateExtension, readDedupExtension, dbxGuardExtension, nacosGuardExtension, nacosGuardForRole } from "./inline-extensions";
import { pendingAsks, CHANNEL_ASK_DENIED_HINT, CHANNEL_ASK_STOP_HINT } from "./ask-gate";
import { readAudit } from "./audit";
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
  test("频道会话：工具级放行闸不弹卡，直接拒绝并说明", async () => {
    const ask = captureHandler(askGateExtension("wecom:测试频道:u1:assistant", new Set(["bash"])));
    const before = pendingAsks.size;
    const r = await ask({ toolName: "bash", input: { command: "ls" } });
    expect(pendingAsks.size).toBe(before);
    expect(r).toEqual({ block: true, reason: CHANNEL_ASK_DENIED_HINT });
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

// ===== loopGuardExtension（工具防循环熔断+授权，统一决策阶段三增补）=====
// 语义：同一会话内同一 name+归一化 args 连续 N 次（默认 3）→ 挂起调用并弹卡三选：
//   允许重试一次（本轮放行，再失败再问）/ 本会话放行（白名单）/ 放弃（isError 停止汇报）；
//   挂起超时（默认 10min，测试注入 50ms）→ block"等待授权超时"，卡保持待答——用户事后批准仍写入授权缓存。
import { loopGuardExtension } from "./inline-extensions";

describe("loopGuardExtension（防循环熔断+授权）", () => {
  test("①前两次放行；第三次挂起弹卡；允许重试一次→放行；第四次同调用立即再挂起；本会话放行→不再问", async () => {
    const h = captureHandler(loopGuardExtension("s-loop", { limit: 3, authTimeoutMs: 50 }));
    const ev = { toolName: "yunxiao_call", input: { tool: "get_work_item", args: { workItemId: "da34ce08" } } };
    await h(ev); await h(ev);
    const third = h(ev); // 第三次：挂起弹卡
    expect(third).toBeInstanceOf(Promise);
    const entry = [...pendingAsks.values()].find((p) => p.question.includes("连续 3 次"));
    expect(entry).toBeTruthy();
    entry!.resolve("允许重试一次");
    expect(await third).toBeUndefined(); // 授权后放行
    const fourth = h(ev); // 再失败 → streak=limit-1 → 立即再挂起
    expect(fourth).toBeInstanceOf(Promise);
    [...pendingAsks.values()].filter((p) => p.question.includes("连续")).at(-1)!.resolve("本会话放行");
    expect(await fourth).toBeUndefined();
    await h(ev); // 白名单：不再问
    await h(ev);
    expect([...pendingAsks.values()].filter((p) => p.question.includes("连续")).length).toBe(2); // 无新卡
  });

  test("频道会话：循环守卫不弹卡，直接停止并说明", async () => {
    const loop = captureHandler(loopGuardExtension("wecom:测试频道:u1:assistant", { limit: 2, authTimeoutMs: 60_000 }));
    await loop({ toolName: "prodlog_search", input: { q: "same" } });
    const before = pendingAsks.size;
    frames.length = 0;
    const r = await loop({ toolName: "prodlog_search", input: { q: "same" } });
    expect(pendingAsks.size).toBe(before);
    expect(r).toEqual({ block: true, reason: CHANNEL_ASK_STOP_HINT });
    // 裁定钉子①：审计行照写，文案不写「挂起等待用户授权」而用频道版「已直接停止」
    expect(readAudit().some((a) => a.action === "tool.loop.block" && a.detail === "同一调用连续 2 次，频道会话无法弹卡授权，已直接停止")).toBe(true);
    // 裁定钉子②：tool-loop-blocked 帧照发不动
    expect(frames.some((f) => f.type === "tool-loop-blocked" && f.tool === "prodlog_search" && f.attempts === 2)).toBe(true);
    expect(frames.some((f) => f.type === "ask")).toBe(false); // 不弹卡：无 ask 帧
  });
  test("Web 会话：熔断仍写审计「挂起等待用户授权」并弹卡（原文案回归钉子）", async () => {
    const h = captureHandler(loopGuardExtension("s-loop-web-audit", { limit: 2, authTimeoutMs: 50 }));
    const ev = { toolName: "prodlog_search", input: { q: "web-audit" } };
    await h(ev); // streak=1 放行
    const second = h(ev); // streak=2 熔断：写审计 + 弹卡挂起
    const entry = [...pendingAsks.values()].filter((p) => p.question.includes("连续 2 次")).at(-1)!;
    entry.resolve("放弃"); // 立即应答释放，不等超时
    expect((await second as any)?.block).toBe(true);
    expect(readAudit().some((a) => a.action === "tool.loop.block" && a.detail === "同一调用连续 2 次，挂起等待用户授权")).toBe(true);
  });

  test("②放弃：block 含放弃语义并写审计；同调用再发会再挂起（由用户逐轮决定）", async () => {
    const h = captureHandler(loopGuardExtension("s-loop2", { limit: 3, authTimeoutMs: 50 }));
    const ev = { toolName: "yunxiao_call", input: { tool: "get_work_item", args: { workItemId: "xxx" } } };
    await h(ev); await h(ev);
    const third = h(ev);
    const entry = [...pendingAsks.values()].filter((p) => p.question.includes("连续 3 次")).at(-1)!;
    entry.resolve("放弃");
    const res = await third as any;
    expect(res?.block).toBe(true);
    expect(res.reason).toContain("放弃");
    expect(readAudit().some((a) => a.action === "tool.loop.block")).toBe(true);
    const fourth = h(ev); // 模型违背纪律重发 → 再挂起（用户逐轮决定）
    expect(fourth).toBeInstanceOf(Promise);
    [...pendingAsks.values()].filter((p) => p.question.includes("连续 3 次")).at(-1)!.resolve("放弃");
    expect((await fourth as any)?.block).toBe(true);
  });

  test("③挂起超时：block 提示事后批准路径；迟到批准写入一次性授权，重发即放行", async () => {
    const h = captureHandler(loopGuardExtension("s-loop3", { limit: 3, authTimeoutMs: 50 }));
    const ev = { toolName: "yunxiao_call", input: { tool: "get_work_item", args: { workItemId: "yyy" } } };
    await h(ev); await h(ev);
    const third = h(ev);
    const res = await third as any; // 不 resolve，等 50ms 超时
    expect(res?.block).toBe(true);
    expect(res.reason).toContain("等待授权超时");
    const lateEntry = [...pendingAsks.values()].filter((p) => p.question.includes("连续 3 次")).at(-1)!;
    lateEntry.resolve("允许重试一次"); // 迟到批准 → one-shot 缓存
    await h(ev); // 重发即放行（async 处理器返回 Promise<undefined>）
    expect(h(ev)).toBeInstanceOf(Promise); // one-shot 已消耗 → 再次挂起
    [...pendingAsks.values()].filter((p) => p.question.includes("连续 3 次")).at(-1)!.resolve("放弃");
  });

  test("④换键清零：同调用×2 → 换 args → 回到原调用不触发", async () => {
    const h = captureHandler(loopGuardExtension("s-loop4", { limit: 3, authTimeoutMs: 50 }));
    const evA = { toolName: "yunxiao_call", input: { tool: "get_work_item", args: { workItemId: "aaa" } } };
    const evB = { toolName: "yunxiao_call", input: { tool: "get_work_item", args: { workItemId: "bbb" } } };
    await h(evA); await h(evA);
    await h(evB); // 换键
    await h(evA); // streak 已清零，重新计数
  });

  test("⑤env 默认阈值：TEAM_PI_TOOL_LOOP_LIMIT=2 时第二次即触发", async () => {
    process.env.TEAM_PI_TOOL_LOOP_LIMIT = "2";
    const h = captureHandler(loopGuardExtension("s-loop5"));
    const ev = { toolName: "read", input: { path: "docs/x.md" } };
    await h(ev);
    const second = h(ev);
    expect(second).toBeInstanceOf(Promise);
    [...pendingAsks.values()].filter((p) => p.question.includes("连续 2 次")).at(-1)!.resolve("放弃");
    delete process.env.TEAM_PI_TOOL_LOOP_LIMIT;
  });
});
