// flow.test.ts — 发布流程编排（v2：项目 publish 块驱动）：闸门通过后的触发 → deploy 事件落盘 → 异步回读 → 终态事件 + SSE
// 用 fake 适配器驱动全链路（不触网）；state.json 走 preload 临时 WF_ROOT，工单号/项目名随机避让同进程其他测试。
// 这里验的就是 core/agent.ts advance() 里那行 scheduleDeploy 的契约：人到闸门拍板后发生什么、失败怎么算。
import { describe, expect, test, beforeEach, afterAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "../paths";
import { loadState, saveState } from "../tickets";
import { runDeployFlow, scheduleDeploy, deployPlanFor, isDeploying, clearDeployInflight, type DeployFlowOpts } from "./flow";
import { registerDeployAdapter, unregisterDeployAdapter, type DeployAdapter, type DeployRequest, type DeployStatus } from "./adapter";
import { writePublishBlock } from "./publish";
import type { DeployConfig, PublishBlock } from "./config";

const SUFX = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const PROJECT = "proj-dpl2"; // 本文件专用项目名（workspace.json 由 publish.test/advance 测试另用他名）
const ids: string[] = [];
const mkTicket = (project = PROJECT, stage = "deployed"): string => {
  const id = `DPL2-${ids.length}-${SUFX}`;
  ids.push(id);
  const s = loadState();
  s.tickets[id] = { id, stage: stage as any, updatedAt: new Date().toISOString(), project };
  saveState(s);
  return id;
};

const CFG: DeployConfig = {
  connections: { "ci-dev": { adapter: "fake-dpl", options: { url: "https://ci.test", envParam: "env" } } },
  environments: [{ id: "test", label: "测试环境" }, { id: "test2", label: "测试环境2" }],
};
const PUB: PublishBlock = {
  connection: "ci-dev", target: "job-1",
  envParams: { test: "prestg-hlk", test2: "prestg2-hlk" },
  params: { branch: "origin/main" },
};

type FakeOpts = { deployId?: string; states?: DeployStatus[]; onDeploy?: (req: DeployRequest) => Promise<void> | void };
const fakeAdapter = (o: FakeOpts = {}): DeployAdapter & { requests: DeployRequest[]; statusCalls: string[] } => {
  const requests: DeployRequest[] = [];
  const statusCalls: string[] = [];
  let i = 0;
  const states = o.states ?? [{ state: "success" as const, detail: "构建成功" }];
  return {
    name: "fake-dpl",
    requests,
    statusCalls,
    async deploy(req) { requests.push(req); if (o.onDeploy) await o.onDeploy(req); return { deployId: o.deployId ?? "F-1", url: "https://ci.test/job/job-1/1/" }; },
    async status(deployId) { statusCalls.push(deployId); const st = states[Math.min(i++, states.length - 1)]; return st; },
  };
};

const eventsOf = (id: string) => (loadState().tickets[id]?.events ?? []);
const deployEvents = (id: string) => eventsOf(id).filter((e) => e.type === "deploy" || e.type === "deploy-done");
const base = (id: string, adapter: DeployAdapter, extra: Partial<DeployFlowOpts> = {}): DeployFlowOpts => ({
  ticketId: id, project: PROJECT, environment: "test", publish: PUB, config: CFG, adapter,
  sleep: async () => {}, pollIntervalMs: 1, timeoutMs: 50, emit: () => {}, ...extra,
});

beforeEach(() => { clearDeployInflight(); });
afterAll(() => {
  const s = loadState();
  for (const id of ids) delete s.tickets[id];
  saveState(s);
  rmSync(join(WF_ROOT, "projects", PROJECT), { recursive: true, force: true });
});

describe("未配置 = 现状（一个字节都不写）", () => {
  test("无 publish 块（publish:null）→ runDeployFlow 返回 null，不产生事件/发布摘要", async () => {
    const id = mkTicket();
    const a = fakeAdapter();
    expect(await runDeployFlow(base(id, a, { publish: null }))).toBeNull();
    expect(eventsOf(id)).toEqual([]);
    expect(loadState().tickets[id]!.deploy).toBeUndefined();
    expect(a.requests).toEqual([]);
  });
  test("publish:undefined 且项目 workspace.json 无块 → 同上（从磁盘现读路径）", async () => {
    const id = mkTicket();
    const a = fakeAdapter();
    expect(await runDeployFlow({ ticketId: id, project: PROJECT, config: CFG, adapter: a, sleep: async () => {}, pollIntervalMs: 1, timeoutMs: 50, emit: () => {} })).toBeNull();
    expect(eventsOf(id)).toEqual([]);
  });
  test("deployPlanFor：publish + 连接存在 + adapter + target 才算启用", () => {
    expect(deployPlanFor(PROJECT, CFG, PUB)).toMatchObject({ enabled: true, adapter: "fake-dpl", target: { id: "job-1" }, options: { url: "https://ci.test" } });
    expect(deployPlanFor(PROJECT, CFG, null)).toMatchObject({ enabled: false }); // 无 publish 块
    expect(deployPlanFor(PROJECT, CFG, { connection: "ghost", target: "j" })).toMatchObject({ enabled: false }); // 连接不存在
    expect(deployPlanFor(PROJECT, null, PUB)).toMatchObject({ enabled: false }); // 无部署配置（连接查不到）
    expect(deployPlanFor(PROJECT, CFG, { connection: "ci-dev", target: " " })).toMatchObject({ enabled: false }); // target 空
    expect(deployPlanFor(PROJECT, CFG, PUB).environments.map((e) => e.id)).toEqual(["test", "test2"]);
  });
});

describe("happy path：envParams 翻译 → 触发 → deploy 事件 → 终态 deploy-done + SSE", () => {
  test("业务环境 test 翻译成适配器参数值 prestg-hlk；适配器收到纯参数与连接 options", async () => {
    const id = mkTicket();
    const frames: any[] = [];
    const a = fakeAdapter({ deployId: "F-9", states: [{ state: "running", detail: "构建中" }, { state: "success", detail: "构建成功" }] });
    const r = await runDeployFlow(base(id, a, { emit: (ev) => frames.push(ev) }));

    expect(r).toMatchObject({ state: "success", deployId: "F-9", triggered: true, environment: "test" });
    // 适配器拿到的是翻译后的参数值（业务环境 id 不出编排层）+ 连接的适配器专属配置
    expect(a.requests[0]).toMatchObject({
      ticketId: id, project: PROJECT,
      environment: "prestg-hlk", // ← envParams[test] 翻译结果
      target: { id: "job-1", params: { branch: "origin/main" } },
      options: { url: "https://ci.test", envParam: "env" },
    });
    expect(a.statusCalls.every((x) => x === "F-9")).toBe(true);

    const evs = deployEvents(id);
    expect(evs.map((e) => e.type)).toEqual(["deploy", "deploy-done"]);
    expect(evs[0]!.detail).toContain("adapter=fake-dpl");
    expect(evs[0]!.detail).toContain("deployId=F-9");
    expect(evs[0]!.detail).toContain("环境=test");
    expect(evs[0]!.detail).toContain("参数值 prestg-hlk"); // 翻译可追溯（人话）
    expect(evs[0]!.state).toBe("running");
    expect(evs[1]!.state).toBe("success");
    expect(frames.map((f) => f.type)).toEqual(["deploy", "deploy", "deploy-done"]);
    expect(loadState().tickets[id]!.deploy).toMatchObject({ state: "success", adapter: "fake-dpl", deployId: "F-9", environment: "test", target: "job-1" });
    expect(isDeploying(id)).toBe(false);
  });

  test("无映射环境回传原值（v1 退化路径，翻译表缺失不劣化）", async () => {
    const id = mkTicket();
    const a = fakeAdapter();
    await runDeployFlow(base(id, a, { environment: "prod-free" }));
    expect(a.requests[0]!.environment).toBe("prod-free");
  });

  test("发布失败（终态 failure）：stage 不动，只落失败状态与事件（回退交给人的决定）", async () => {
    const id = mkTicket();
    const a = fakeAdapter({ states: [{ state: "running" }, { state: "failure", detail: "构建结果 FAILURE" }] });
    const r = await runDeployFlow(base(id, a));
    expect(r?.state).toBe("failure");
    const t = loadState().tickets[id]!;
    expect(t.stage).toBe("deployed");
    expect(t.deploy?.state).toBe("failure");
    expect(deployEvents(id).at(-1)).toMatchObject({ type: "deploy-done", state: "failure" });
  });
});

describe("配置性失败：连接缺失 / 适配器未注册（如实落事件与摘要，不静默）", () => {
  test("publish 引用的连接不在 deploy.json → unknown 事件 + 摘要（adapter 用连接名占位），不触发", async () => {
    const id = mkTicket();
    const a = fakeAdapter();
    const r = await runDeployFlow(base(id, a, { publish: { connection: "ghost", target: "job-x" } }));
    expect(r).toMatchObject({ state: "unknown", triggered: false });
    const evs = deployEvents(id);
    expect(evs[0]).toMatchObject({ type: "deploy", state: "unknown" });
    expect(evs[0]!.detail).toMatch(/ghost 未在部署配置里定义/);
    expect(loadState().tickets[id]!.deploy).toMatchObject({ state: "unknown", adapter: "ghost" });
    expect(a.requests).toEqual([]);
  });
  test("连接的适配器未注册 → unknown 事件（含已注册清单），不触发", async () => {
    const id = mkTicket();
    const a = fakeAdapter();
    const cfg = { connections: { "ci-dev": { adapter: "no-such-adapter" } } };
    // 不注入 adapter：走注册表查找路径（opts.adapter 为空才查注册表）
    const r = await runDeployFlow(base(id, a, { config: cfg as DeployConfig, adapter: undefined }));
    expect(r).toMatchObject({ state: "unknown", triggered: false });
    expect(deployEvents(id)[0]!.detail).toMatch(/no-such-adapter 未注册/);
    expect(a.requests).toEqual([]);
  });
  test("publish 缺 target → unknown 事件（校验兜底：磁盘上的半截块不触发空目标发布）", async () => {
    const id = mkTicket();
    const a = fakeAdapter();
    const r = await runDeployFlow(base(id, a, { publish: { connection: "ci-dev", target: "  " } }));
    expect(r).toMatchObject({ state: "unknown", triggered: false });
    expect(deployEvents(id)[0]!.detail).toMatch(/target/);
  });
});

describe("从磁盘读 publish 块（advance 不带 publish 的既有块路径）", () => {
  test("项目 workspace.json 已有块 → scheduleDeploy/runDeployFlow 按既有块触发", async () => {
    mkdirSync(join(WF_ROOT, "projects", PROJECT), { recursive: true });
    writeFileSync(join(WF_ROOT, "projects", PROJECT, "workspace.json"), JSON.stringify({ name: PROJECT, kind: "project", publish: PUB }));
    const id = mkTicket();
    const a = fakeAdapter({ deployId: "F-DISK" });
    const r = await runDeployFlow({ ticketId: id, project: PROJECT, environment: "test2", config: CFG, adapter: a, sleep: async () => {}, pollIntervalMs: 1, timeoutMs: 50, emit: () => {} });
    expect(r).toMatchObject({ state: "success", triggered: true });
    expect(a.requests[0]).toMatchObject({ environment: "prestg2-hlk", target: { id: "job-1" } }); // test2 翻译
  });
  test("scheduleDeploy：有块 → scheduled:true；无块 → false（advance 据此不刷日志）", async () => {
    const id = mkTicket();
    expect(scheduleDeploy({ ticketId: id, project: PROJECT, config: CFG, adapter: fakeAdapter(), publish: PUB }).scheduled).toBe(true);
    expect(scheduleDeploy({ ticketId: id, project: PROJECT, config: CFG, adapter: fakeAdapter(), publish: null }).scheduled).toBe(false);
  });
});

describe("在飞去重", () => {
  test("同工单发布中再触发 → 返回 null 不重复起轮询", async () => {
    const id = mkTicket();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const a = fakeAdapter({ states: [{ state: "running" }, { state: "success" }], onDeploy: () => gate });
    const p1 = runDeployFlow(base(id, a));
    await new Promise((r) => setTimeout(r, 5)); // 让第一次进入 inflight
    expect(isDeploying(id)).toBe(true);
    const p2 = runDeployFlow(base(id, a));
    expect(await p2).toBeNull();
    release();
    expect((await p1)?.state).toBe("success");
  });
});

describe("writePublishBlock 与编排闭环（落盘后按块触发的最小验证）", () => {
  test("写块 → runDeployFlow 从磁盘读到并触发（advance 先写后调度的同构路径）", async () => {
    const { block } = writePublishBlock(PROJECT, PUB);
    const id = mkTicket();
    const a = fakeAdapter({ deployId: "F-W" });
    const r = await runDeployFlow({ ticketId: id, project: PROJECT, environment: "test", config: CFG, adapter: a, sleep: async () => {}, pollIntervalMs: 1, timeoutMs: 50, emit: () => {} });
    expect(block.connection).toBe("ci-dev");
    expect(r?.triggered).toBe(true);
    expect(a.requests[0]!.environment).toBe("prestg-hlk");
  });
});
