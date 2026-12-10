// agent-guard-chain.test.ts — 批次 1 审查缺口（BATCH-EXEC 任务 2.9）：runRole 包装（runWithTicket，见
// call-context.ts）+ nacosGuardForRole 装配（见 inline-extensions.ts）的全链路守护。不需要隔离环境：
// mock 摩掉引擎（@earendil-works/pi-coding-agent 的 createAgentSession/DefaultResourceLoader/…），
// 数据目录由 bunfig preload（scripts/test-preload.ts）指向临时目录，其余全走真实现——角色取 preload
// 夹具 roles.json 的 explorer（readOnly:true），models/auth 夹具写入临时 AGENT_DIR，历史/事件落临时 WF_ROOT。
// 泄漏面已核：引擎包的值导出仅被 agent.ts（会话创建，仅集成测试触达且单测阶段全 skip）与 security.ts
// （createSafeBash/createSafeWrite 的底层定义，单测不调用）使用；Bun 的模块 mock 进程级存活且
// mock.restore 不还原——本文件对引擎包的 mock 因此对同进程后续测试可见，但上述使用面意味着行为不受影响。
// 断言：①进入 runRole 时 operator/ticket 在调用上下文可见；②正常/异常退出后上下文恢复为进入前；
// ③guard 只在 readOnly:true 角色装配，且装配出的 guard 真的拦 nacos 写、放只读。
import { afterEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_DIR } from "./paths";
import { runWithOperator, currentOperator } from "./auth";
import { currentTicket, runWithTicket } from "./call-context";

// ---- 引擎 fake：捕获 DefaultResourceLoader 配置（验 guard 装配）与 createAgentSession 时的调用上下文 ----
const loaderCfgs: any[] = [];
const createdAt: { operator?: string; ticket?: string } = {};
let failNextCreate: Error | null = null;

function makeFakeSession(tag: string) {
  const listeners: ((e: any) => void)[] = [];
  return {
    tag,
    agent: { state: { model: { id: "m", provider: "fake" }, isStreaming: false } },
    modelRuntime: { getModel: () => ({ id: "m", provider: "fake" }) },
    getActiveToolNames: () => ["read"],
    async setModel() {},
    setThinkingLevel() {},
    subscribe(fn: (e: any) => void) { listeners.push(fn); },
    async prompt(_text: string) {
      const fire = (e: any) => { for (const fn of [...listeners]) fn(e); };
      fire({ type: "message_end", message: { role: "assistant", provider: "fake", model: "m", content: [{ type: "text", text: `fake-reply:${tag}` }] } });
      fire({ type: "agent_end" }); // 走真实现收尾：lastReplyOf/appendHist/watchStop/emit done
    },
    async abort() {},
    dispose() {},
    async waitForIdle() {},
  };
}

function makeFakeSessionManager() {
  return { appendMessage() {}, buildSessionContext: () => ({ messages: [] }), getSessionFile: () => "fake-session.jsonl", dispose() {} };
}

mock.module("@earendil-works/pi-coding-agent", () => ({
  createAgentSession: async () => {
    if (failNextCreate) { const e = failNextCreate; failNextCreate = null; throw e; }
    createdAt.operator = currentOperator(); // 在 runRole 链内采样调用上下文（operator 来自外层 runWithOperator）
    createdAt.ticket = currentTicket();     // ticket 来自 runRole 包装层的 runWithTicket
    return { session: makeFakeSession(`s${loaderCfgs.length}`) };
  },
  DefaultResourceLoader: class {
    cfg: any;
    constructor(cfg: any) { this.cfg = cfg; loaderCfgs.push(cfg); }
    async reload() {}
  },
  ModelRuntime: { create: async () => ({ getModel: () => ({ id: "m", provider: "fake" }) }) },
  SessionManager: {
    create: () => makeFakeSessionManager(),
    open: () => { throw new Error("测试夹具无历史会话文件"); },
  },
  SettingsManager: { create: () => ({}) },
  // security.ts 引擎包值导出（单测不触达，仅为让模块加载不炸）
  createBashToolDefinition: () => ({ name: "bash", label: "Bash", description: "fake", execute: async () => { throw new Error("tests: engine disabled"); } }),
  createWriteToolDefinition: () => ({ name: "write", label: "Write", description: "fake", execute: async () => { throw new Error("tests: engine disabled"); } }),
}));

// mock 注册之后再加载 agent.ts，确保引擎绑定落到 fake 上
const agent = await import("./agent");

// ---- 临时 AGENT_DIR 夹具：models-store（fake/m，角色 explorer 的模型 fake/m:low 能解析）+ 操作者 key ----
const OPERATOR = "op-guard-a";
function writeFixtures() {
  mkdirSync(AGENT_DIR, { recursive: true });
  const storePath = join(AGENT_DIR, "models-store.json");
  const store = existsSync(storePath) ? JSON.parse(readFileSync(storePath, "utf8")) : {};
  store.fake ??= { models: [{ id: "m" }] }; // 只补 fake provider，不动其他 provider（同进程其他测试共用临时目录）
  writeFileSync(storePath, JSON.stringify(store));
  writeFileSync(join(AGENT_DIR, `auth-${OPERATOR}.json`), JSON.stringify({ fake: { key: "k-guard-test" } }));
}

afterEach(() => {
  failNextCreate = null;
  for (const key of [...agent.sessions.keys()]) agent.disposeSession(key); // 收会话与看门狗计时器
});

describe("runRole 全链路守护：runWithTicket 调用上下文 × nacosGuardForRole 装配", () => {
  test("进入 runRole 时 operator/ticket 在调用上下文可见；正常退出恢复进入前状态；guard 恰好装配在 readOnly 角色", async () => {
    writeFixtures();
    expect(currentOperator()).toBe("legacy"); // 进入前
    expect(currentTicket()).toBe("");
    const r = await runWithOperator(OPERATOR, () => agent.runRole("c-guard-a", "explorer"));
    expect(r.reply).toContain("fake-reply"); // 引擎 fake 走通整条链（含真实现的历史落盘/看门狗收尾）
    expect(createdAt.operator).toBe(OPERATOR); // 链内 operator 可见（扩展经 globalThis 桥读同一 store）
    expect(createdAt.ticket).toBe("c-guard-a"); // 链内 ticket 可见（runWithTicket）
    expect(currentOperator()).toBe("legacy"); // 正常退出：operator 恢复进入前
    expect(currentTicket()).toBe("");          // 正常退出：ticket 恢复进入前
    // explorer（readOnly:true，无 ask 工具、无 dbx 配置）→ extensionFactories 恰为 read-dedup + nacos-guard
    const names = loaderCfgs.at(-1)!.extensionFactories.map((x: any) => x.name);
    expect(names).toEqual(["read-dedup", "nacos-guard"]);
  });

  test("嵌套工单上下文：runRole 内取最内层工单号，退出后外层上下文在 continuation 内恢复", async () => {
    await runWithTicket("OUTER-T", async () => {
      await agent.runRole("c-guard-b", "explorer");
      expect(createdAt.ticket).toBe("c-guard-b"); // runRole 的 ticket 覆盖外层（最内层生效）
      expect(currentTicket()).toBe("OUTER-T");    // runRole 退出：外层工单号在链上恢复可见
    });
    expect(currentTicket()).toBe(""); // 出外层后无残留（runWithTicket 不留上下文尾巴）
  });

  test("异常退出恢复：引擎阶段抛错与未知角色拒绝后，上下文均还原进入前", async () => {
    failNextCreate = new Error("引擎炸了"); // 会话创建深处抛错：ALS unwind 不吞上下文
    await expect(runWithOperator(OPERATOR, () => agent.runRole("c-guard-c", "explorer"))).rejects.toThrow("引擎炸了");
    expect(currentTicket()).toBe("");
    expect(currentOperator()).toBe("legacy");
    await expect(agent.runRole("c-guard-d", "no-such-role")).rejects.toThrow(/未知角色/); // 一进来就 throw 的路径
    expect(currentTicket()).toBe("");
    expect(currentOperator()).toBe("legacy");
  });

  test("guard 只在 readOnly:true 装配：每次 explorer 链路都装配；装配出的 guard 真的拦写放读", async () => {
    const { nacosGuardForRole } = await import("./inline-extensions");
    expect(nacosGuardForRole({ readOnly: true }).map((x: any) => x.name)).toEqual(["nacos-guard"]);
    expect(nacosGuardForRole({ readOnly: false })).toEqual([]); // 非只读角色不挂
    expect(nacosGuardForRole({})).toEqual([]);                  // 缺 readOnly 字段不挂（向后兼容）
    // runRole 真实装配位捕获的 guard：每个走完整装配的 explorer 链路都带 nacos-guard（含异常路径前的那次装配）
    const guardCfgs = loaderCfgs.filter((c) => c.extensionFactories.some((x: any) => x.name === "nacos-guard"));
    expect(guardCfgs.length).toBeGreaterThanOrEqual(2);
    for (const c of guardCfgs) expect(c.extensionFactories.map((x: any) => x.name)).toEqual(["read-dedup", "nacos-guard"]);
    // 装配出的 guard 实例在真实 tool_call 事件上生效：publish_config 拦、get_config 放、非 nacos 工具不拦
    const guard = guardCfgs[0].extensionFactories.find((x: any) => x.name === "nacos-guard");
    const handlers: any[] = [];
    guard.factory({ on: (ev: string, fn: any) => { if (ev === "tool_call") handlers.push(fn); } });
    expect(handlers).toHaveLength(1);
    expect(handlers[0]({ toolName: "nacos_call", input: { tool: "publish_config" } })).toMatchObject({ block: true });
    expect(handlers[0]({ toolName: "nacos_call", input: { tool: "get_config" } })).toBeUndefined();
    expect(handlers[0]({ toolName: "read", input: { path: "x" } })).toBeUndefined();
  });
});
