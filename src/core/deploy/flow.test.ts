// flow.test.ts — 发布流程编排（G-1 集成点）：闸门通过后的触发 → deploy 事件落盘 → 异步回读 → 终态事件 + SSE
// 用 fake 适配器驱动全链路（不触网）；state.json 走 preload 临时 WF_ROOT，工单号随机避让同进程其他测试。
// 这里验的就是 core/agent.ts advance() 里那一行 scheduleDeploy 的契约：人到闸门拍板后发生什么、失败怎么算。
import { describe, expect, test, beforeEach, afterAll } from "bun:test";
import { loadState, saveState } from "../tickets";
import { runDeployFlow, scheduleDeploy, deployPlanFor, isDeploying, clearDeployInflight, type DeployFlowOpts } from "./flow";
import { registerDeployAdapter, unregisterDeployAdapter, type DeployAdapter, type DeployRequest, type DeployStatus } from "./adapter";
import type { DeployConfig } from "./config";

const SUFX = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const ids: string[] = [];
const mkTicket = (project = "proj-dpl", stage = "deployed"): string => {
  const id = `DPL-${ids.length}-${SUFX}`;
  ids.push(id);
  const s = loadState();
  s.tickets[id] = { id, stage: stage as any, updatedAt: new Date().toISOString(), project };
  saveState(s);
  return id;
};

const CFG: DeployConfig = {
  adapter: "fake-dpl",
  environments: [{ id: "prestg", label: "测试环境" }],
  targets: { "proj-dpl": { target: "job-1", params: { branch: "origin/main" } } },
  options: { envParam: "env" },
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
  ticketId: id, project: "proj-dpl", environment: "prestg", config: CFG, adapter,
  sleep: async () => {}, pollIntervalMs: 1, timeoutMs: 50, emit: () => {}, ...extra,
});

beforeEach(() => { clearDeployInflight(); });
afterAll(() => {
  const s = loadState();
  for (const id of ids) delete s.tickets[id];
  saveState(s);
});

describe("未配置 = 现状（一个字节都不写）", () => {
  test("config=null → runDeployFlow 返回 null，不产生事件/发布摘要", async () => {
    const id = mkTicket();
    const a = fakeAdapter();
    expect(await runDeployFlow(base(id, a, { config: null }))).toBeNull();
    expect(eventsOf(id)).toEqual([]);
    expect(loadState().tickets[id]!.deploy).toBeUndefined();
    expect(a.requests).toEqual([]);
  });
  test("adapter 为空串 → 同上；scheduleDeploy 返回 scheduled:false（advance 侧据此不刷日志）", async () => {
    const id = mkTicket();
    const a = fakeAdapter();
    expect(await runDeployFlow(base(id, a, { config: { adapter: "" } }))).toBeNull();
    expect(scheduleDeploy({ ticketId: id, project: "proj-dpl", config: { adapter: "" }, adapter: a }).scheduled).toBe(false);
    expect(eventsOf(id)).toEqual([]);
  });
  test("deployPlanFor：有 adapter 且 project 有映射（或 * 兜底）才算启用", () => {
    expect(deployPlanFor("proj-dpl", CFG)).toMatchObject({ enabled: true, adapter: "fake-dpl", target: { id: "job-1" } });
    expect(deployPlanFor("proj-unknown", CFG)).toMatchObject({ enabled: true, target: null }); // 无映射无兜底
    expect(deployPlanFor("proj-dpl", null)).toMatchObject({ enabled: false });
  });
});

describe("happy path：触发 → deploy 事件（含 deployId/环境）→ 终态 deploy-done + SSE", () => {
  test("状态 running→running→success：事件按序落盘，Ticket.deploy 落终态，SSE 帧完整", async () => {
    const id = mkTicket();
    const frames: any[] = [];
    const a = fakeAdapter({ deployId: "F-9", states: [{ state: "running", detail: "构建中" }, { state: "running", detail: "构建中" }, { state: "success", detail: "构建成功" }] });
    const r = await runDeployFlow(base(id, a, { emit: (ev) => frames.push(ev) }));

    expect(r).toMatchObject({ state: "success", deployId: "F-9", triggered: true, environment: "prestg" });
    // 适配器拿到的是配置解析后的目标 + 人工选的环境（决策在弹窗，执行在这里）
    expect(a.requests[0]).toMatchObject({ ticketId: id, project: "proj-dpl", environment: "prestg", target: { id: "job-1", params: { branch: "origin/main" } } });
    // 适配器只收 deployId 回读（编排层不持有平台细节）
    expect(a.statusCalls.every((x) => x === "F-9")).toBe(true);

    const evs = deployEvents(id);
    expect(evs.map((e) => e.type)).toEqual(["deploy", "deploy-done"]);
    expect(evs[0]!.detail).toContain("adapter=fake-dpl");
    expect(evs[0]!.detail).toContain("deployId=F-9");
    expect(evs[0]!.detail).toContain("环境=prestg");
    expect(evs[0]!.state).toBe("running");
    expect(evs[1]!.state).toBe("success");
    expect(evs[1]!.detail).toContain("deployId=F-9");

    // 看板摘要（/state 直接透出，卡片不用额外请求）
    expect(loadState().tickets[id]!.deploy).toMatchObject({ state: "success", adapter: "fake-dpl", deployId: "F-9", environment: "prestg", target: "job-1" });
    // SSE：触发中 + 已触发 + 终态（前端据此轻拉 /state）
    expect(frames.map((f) => f.type)).toEqual(["deploy", "deploy", "deploy-done"]);
    expect(frames.at(-1)).toMatchObject({ ticket: id, state: "success", adapter: "fake-dpl" });
    expect(isDeploying(id)).toBe(false);
  });

  test("发布失败（终态 failure）：stage 不动，只落失败状态与事件（回退交给人的决定）", async () => {
    const id = mkTicket();
    const a = fakeAdapter({ states: [{ state: "running" }, { state: "failure", detail: "构建结果 FAILURE" }] });
    const r = await runDeployFlow(base(id, a));
    expect(r?.state).toBe("failure");
    const t = loadState().tickets[id]!;
    expect(t.stage).toBe("deployed"); // 发布失败不回退状态机
    expect(t.deploy?.state).toBe("failure");
    expect(deployEvents(id).at(-1)).toMatchObject({ type: "deploy-done", state: "failure" });
  });
});

describe("失败与边界：触发失败 / 适配器未注册 / 无目标 / 轮询超时", () => {
  test("触发抛错 → deploy-done failure，事件里带原因；不产生「已触发」事件", async () => {
    const id = mkTicket();
    const a = fakeAdapter({ onDeploy: () => { throw new Error("触发失败 HTTP 403"); } });
    const r = await runDeployFlow(base(id, a));
    expect(r).toMatchObject({ state: "failure", triggered: false });
    const evs = deployEvents(id);
    expect(evs.length).toBe(1);
    expect(evs[0]).toMatchObject({ type: "deploy-done", state: "failure" });
    expect(evs[0]!.detail).toContain("403");
    expect(loadState().tickets[id]!.deploy?.state).toBe("failure");
    expect(isDeploying(id)).toBe(false);
  });

  test("配置了但适配器没注册 → unknown + 明确提示（名字拼错不至于静默永远「发布中」）", async () => {
    const id = mkTicket();
    const r = await runDeployFlow(base(id, fakeAdapter(), { adapter: undefined, config: { ...CFG, adapter: "not-registered-x" } }));
    expect(r?.state).toBe("unknown");
    expect(r?.detail).toContain("未注册");
    expect(deployEvents(id)[0]!.detail).toContain("未注册");
  });

  test("project 无目标映射（无 * 兜底）→ unknown + 说明，不触发适配器", async () => {
    const id = mkTicket("proj-unmapped");
    const a = fakeAdapter();
    const r = await runDeployFlow(base(id, a, { project: "proj-unmapped" }));
    expect(r?.state).toBe("unknown");
    expect(a.requests).toEqual([]);
    expect(deployEvents(id)[0]!.detail).toContain("未配置发布目标");
  });

  test("回读一直 running 到超时 → unknown（如实说超时，不谎报成功）", async () => {
    const id = mkTicket();
    const a = fakeAdapter({ states: [{ state: "running", detail: "构建中" }] });
    const r = await runDeployFlow(base(id, a, { timeoutMs: 3, pollIntervalMs: 1 }));
    expect(r?.state).toBe("unknown");
    expect(r?.detail).toContain("回读超时");
    expect(loadState().tickets[id]!.deploy?.state).toBe("unknown");
  });

  test("状态回读抛错 → 按 unknown 处理（适配器抛错不能炸掉编排）", async () => {
    const id = mkTicket();
    const a: DeployAdapter = { name: "fake-dpl", async deploy() { return { deployId: "x#1" }; }, async status() { throw new Error("网络炸了"); } };
    const r = await runDeployFlow(base(id, a));
    expect(r?.state).toBe("unknown");
    expect(r?.detail).toContain("状态回读异常");
  });
});

describe("在飞去重：同工单不并发起两次发布", () => {
  test("第一次未结束时第二次 runDeployFlow 直接返回 null；scheduleDeploy 返回 scheduled:false", async () => {
    const id = mkTicket();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const a = fakeAdapter({ onDeploy: () => gate });
    const first = runDeployFlow(base(id, a));
    await Promise.resolve(); // 让 inflight 登记生效
    expect(isDeploying(id)).toBe(true);
    expect(await runDeployFlow(base(id, a))).toBeNull();
    expect(scheduleDeploy({ ticketId: id, project: "proj-dpl", config: CFG, adapter: a }).scheduled).toBe(false);
    release();
    expect((await first)?.state).toBe("success");
    expect(isDeploying(id)).toBe(false);
  });
});

describe("scheduleDeploy：advance 的非阻塞接入点", () => {
  test("已配置 → scheduled:true，promise 后台跑完（不阻塞调用方）", async () => {
    const id = mkTicket();
    const a = fakeAdapter();
    const out = scheduleDeploy({ ticketId: id, project: "proj-dpl", environment: "prestg", config: CFG, adapter: a, sleep: async () => {}, pollIntervalMs: 1, timeoutMs: 20, emit: () => {} });
    expect(out.scheduled).toBe(true);
    const r = await out.promise!;
    expect(r?.state).toBe("success");
    expect(deployEvents(id).length).toBe(2);
  });

  test("注册表路径：config.adapter 按名查注册表（不显式注入 adapter）", async () => {
    const id = mkTicket();
    const a = fakeAdapter();
    registerDeployAdapter(a);
    try {
      const out = scheduleDeploy({ ticketId: id, project: "proj-dpl", environment: "prestg", config: CFG, sleep: async () => {}, pollIntervalMs: 1, timeoutMs: 20, emit: () => {} });
      expect(out.scheduled).toBe(true);
      expect((await out.promise!)?.state).toBe("success");
      expect(a.requests.length).toBe(1);
    } finally { unregisterDeployAdapter(a.name); }
  });
});
