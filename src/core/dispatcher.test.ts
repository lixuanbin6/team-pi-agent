// dispatcher.test.ts — 模式 C H4：中心任务派发器（派发匹配/超时回收重派/单持有者/重复拒绝/灰度/回报推进）
// 真通道链路（匹配 → poll 领取 → 租约观测 → 回报结算）走真实 hub（runners.json 注入 tmp 文件，内存队列重置）；
// 超时/回收路径用 enqueue 替身（瞬时 reject，不等 900s）；灰度用 deps.env 注入。工单存在性一律注入覆盖（不碰 state.json）。
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { registerRunner, pollForRunner, resultForRunner, enqueueForRunner, RemoteCallError, __resetRunnerQueueForTest, REMOTE_CALL_TIMEOUT_MAX_MS } from "./runner-hub";
import {
  enqueueDispatch, dispatchTick, queueSnapshot, requeueDispatch,
  dispatchPushEnabled, dispatchAutoEnabled, dispatchDefaultLabels,
  dispatchIntervalMs, dispatchTimeoutMs, dispatchMaxAttempts,
  startDispatchLoop, stopDispatchLoop, __resetDispatcherForTest,
  DispatchError, DISPATCH_INTERVAL_DEFAULT_MS, DISPATCH_TIMEOUT_DEFAULT_MS, DISPATCH_MAX_ATTEMPTS_DEFAULT,
} from "./dispatcher";
import type { DispatchTask, DispatchDeps } from "./dispatcher";

const DIR = join(import.meta.dir, ".ekko-tmp", "dispatcher-test");
const FILE = join(DIR, "runners.json");
const ENV_ON: Record<string, string | undefined> = { TEAM_PI_DISPATCH_ENABLED: "1" };

beforeEach(() => { mkdirSync(DIR, { recursive: true }); __resetRunnerQueueForTest(); __resetDispatcherForTest(); });
afterEach(() => { __resetDispatcherForTest(); __resetRunnerQueueForTest(); rmSync(DIR, { recursive: true, force: true }); });

/** promise 结算 flush（resultForRunner resolve 后 handler 在 microtask/宏任务里落状态） */
const flush = () => new Promise<void>((r) => setTimeout(r, 20));
/** 不 await 的在途 promise 必须挂 catch（防 afterEach 重置 reject 变 unhandled rejection） */
const track = (p: Promise<unknown>) => { p.catch(() => {}); return p; };

const enq = (ticketId: string, opts: Partial<Parameters<typeof enqueueDispatch>[1]> = {}): DispatchTask =>
  enqueueDispatch(ticketId, {
    labels: ["bash"], enabled: true, ticketExists: () => true, env: ENV_ON, ...opts,
  });

describe("灰度开关与缺省参数", () => {
  test("TEAM_PI_DISPATCH_ENABLED 默认关；AUTO 分闸默认关且依赖总闸", () => {
    expect(dispatchPushEnabled()).toBe(false);
    expect(dispatchPushEnabled({})).toBe(false);
    expect(dispatchPushEnabled({ TEAM_PI_DISPATCH_ENABLED: "1" })).toBe(true);
    expect(dispatchPushEnabled({ TEAM_PI_DISPATCH_ENABLED: "TRUE" })).toBe(true);
    expect(dispatchPushEnabled({ TEAM_PI_DISPATCH_ENABLED: "0" })).toBe(false);
    // AUTO：总闸不开，AUTO=1 也不开（双闸）
    expect(dispatchAutoEnabled({ TEAM_PI_DISPATCH_AUTO: "1" })).toBe(false);
    expect(dispatchAutoEnabled({ TEAM_PI_DISPATCH_ENABLED: "1", TEAM_PI_DISPATCH_AUTO: "1" })).toBe(true);
    expect(dispatchAutoEnabled({ TEAM_PI_DISPATCH_ENABLED: "1" })).toBe(false);
  });

  test("缺省参数：循环 2s / 超时 900s / 最多尝试 2 次；超时上限对齐 H2 通道 900s", () => {
    expect(DISPATCH_INTERVAL_DEFAULT_MS).toBe(2_000);
    expect(DISPATCH_TIMEOUT_DEFAULT_MS).toBe(REMOTE_CALL_TIMEOUT_MAX_MS);
    expect(DISPATCH_MAX_ATTEMPTS_DEFAULT).toBe(2);
    expect(dispatchTimeoutMs({})).toBe(900_000);
    expect(dispatchTimeoutMs({ DISPATCH_TIMEOUT_MS: "5000" })).toBe(5_000);
    expect(dispatchMaxAttempts({ DISPATCH_MAX_ATTEMPTS: "3" })).toBe(3);
    expect(dispatchIntervalMs({ DISPATCH_INTERVAL_MS: "100" })).toBe(100);
  });

  test("自动入队缺省标签：TEAM_PI_DISPATCH_LABELS 逗号分隔；未配 → bash", () => {
    expect(dispatchDefaultLabels({})).toEqual(["bash"]);
    expect(dispatchDefaultLabels({ TEAM_PI_DISPATCH_LABELS: " mvn , git ,mvn " })).toEqual(["mvn", "git"]);
  });
});

describe("enqueueDispatch（入队守门）", () => {
  test("灰度关 → DispatchError:disabled（手动 API 与自动入队同被拒）", () => {
    expect(() => enqueueDispatch("TK-GATE", { labels: ["bash"] })).toThrow(DispatchError);
    try { enqueueDispatch("TK-GATE", { labels: ["bash"] }); } catch (e) {
      expect((e as DispatchError).code).toBe("disabled");
    }
  });

  test("缺 ticketId / 未知工单（缺省查 state.json）→ DispatchError", () => {
    expect(() => enqueueDispatch("", { enabled: true })).toThrow(DispatchError);
    // 真实 state.json 不会有这张假票 → unknown-ticket
    expect(() => enqueueDispatch("TK-NOPE-NOEXIST-9999", { enabled: true, labels: ["bash"] })).toThrow(/未知工单/);
  });

  test("labels 归一：trim/去空/去重；空 labels → bad-request", () => {
    const t = enq("TK-LABELS", { labels: [" bash ", "bash", "", "mvn"] });
    expect(t.labels).toEqual(["bash", "mvn"]);
    expect(() => enq("TK-NOLABEL", { labels: [] })).toThrow(/标签为空/);
    expect(() => enq("TK-NOLABEL", { labels: ["  "] })).toThrow(DispatchError);
  });

  test("单工单单持有者：同票同阶段在途（pending）→ 重复派发拒绝（locked）；不同阶段可并存", () => {
    const t1 = enq("TK-LOCK", {});
    expect(t1.state).toBe("pending");
    try {
      enq("TK-LOCK", {});
      throw new Error("应当拒绝");
    } catch (e) {
      expect((e as DispatchError).code).toBe("locked");
      expect((e as Error).message).toContain("单持有者");
    }
    const t2 = enq("TK-LOCK", { stage: "done" }); // 不同阶段 → 允许（锁按 票:阶段 粒度）
    expect(t2.state).toBe("pending");
    expect(t2.stage).toBe("done");
  });

  test("instruction 缺省生成；带 command 时载荷描述以指令为主体", () => {
    const a = enq("TK-INSTR-1", {});
    expect(a.instruction).toContain("TK-INSTR-1");
    expect(a.instruction).toContain("developing");
    const b = enq("TK-INSTR-2", { command: "bun test src/core" });
    expect(b.command).toBe("bun test src/core");
    expect(b.instruction).toContain("bun test src/core");
  });
});

describe("dispatchTick（派发匹配 + 通道下发 + 租约观测）", () => {
  test("能力标签命中 → 下发 dispatched；无匹配挂起 pending；poll 领取 → running + 持有者", () => {
    const { runnerId, token } = registerRunner("disp-runner", ["bash", "mvn"], { file: FILE });
    const hit = enq("TK-HIT", { labels: ["bash", "mvn"], command: "echo hi" });
    const miss = enq("TK-MISS", { labels: ["nobody-has-this"] });
    const r1 = dispatchTick({ file: FILE, env: ENV_ON });
    expect(r1.pushed).toBe(1); // 命中的推出，无匹配的挂起
    expect(hit.state).toBe("dispatched");
    expect(hit.matched).toBe("disp-runner");
    expect(miss.state).toBe("pending");
    // 通道载荷：tool = 首个资源需求标签；args = 工单执行指令（kind/ticketId/stage/labels/instruction/command）
    const poll = pollForRunner(runnerId, token, { file: FILE });
    expect(poll.ok && poll.calls).toHaveLength(1);
    if (!poll.ok) return;
    const call = poll.calls[0]!;
    expect(call.tool).toBe("bash");
    expect(call.args).toMatchObject({
      kind: "ticket-dispatch", ticketId: "TK-HIT", stage: "developing",
      command: "echo hi", instruction: "执行指令：echo hi", labels: ["bash", "mvn"],
    });
    // 租约观测：hub pollForRunner 已锁定归属 → 下一拍 dispatched → running
    const r2 = dispatchTick({ file: FILE, env: ENV_ON });
    expect(r2.leased).toBe(1);
    expect(hit.state).toBe("running");
    expect(hit.holder).toBe("disp-runner"); // 租约观测校正（此处与匹配目标一致）
    // 回报推进状态机：ok:true → done（结果摘要入库）
    expect(resultForRunner(runnerId, token, call.callId, { ok: true, result: "hi" }, { file: FILE })).toEqual({ ok: true });
    return flush().then(() => {
      expect(hit.state).toBe("done");
      expect(hit.result).toBe("hi");
      expect(hit.holder).toBe("disp-runner");
      const snap = queueSnapshot();
      expect(snap.counts.done).toBe(1);
      expect(snap.counts.pending).toBe(1); // miss 还挂着
      expect(snap.activeCount).toBe(1);
    });
  });

  test("回报 ok:false → failed（runner 明确说干不了 = 拿到结果，不自动重试）", async () => {
    const { runnerId, token } = registerRunner("fail-runner", ["bash"], { file: FILE });
    const t = enq("TK-FAIL", {});
    dispatchTick({ file: FILE, env: ENV_ON });
    const poll = pollForRunner(runnerId, token, { file: FILE });
    if (!poll.ok || !poll.calls[0]) throw new Error("应当领到调用");
    resultForRunner(runnerId, token, poll.calls[0]!.callId, { ok: false, error: "本机没装 mvn" }, { file: FILE });
    await flush();
    expect(t.state).toBe("failed");
    expect(t.lastError).toBe("本机没装 mvn");
    expect(t.attempts).toBe(0); // 回报失败不烧回收预算
    expect(queueSnapshot().counts.failed).toBe(1);
  });

  test("灰度关：已入队 pending 不推新（只 drain 在途）", () => {
    const t = enq("TK-OFF", {}); // 入队时注入 enabled:true
    const r = dispatchTick({ file: FILE, env: {} }); // tick 时灰度关
    expect(r.pushed).toBe(0);
    expect(t.state).toBe("pending");
  });

  test("灰度开：无在线 runner → pending 挂起不报错", () => {
    const t = enq("TK-IDLE", {});
    const r = dispatchTick({ file: FILE, env: ENV_ON }); // 无 runner 注册
    expect(r.pushed).toBe(0);
    expect(t.state).toBe("pending");
  });
});

describe("超时回收重派（enqueue 替身，瞬时 reject）", () => {
  /** 在线 runner 替身：不读真实 runners.json（真实文件里的 lixb-macmini 在线与否不该影响单测） */
  const fakeRunners = (() => [{ id: "r-fake", name: "fake-runner", capabilities: ["bash", "mvn"], lastSeen: Date.now(), online: true }]) as unknown as DispatchDeps["runners"];
  const timeoutStub = (log: { callId: string; tool: string; timeoutMs: number; labels: unknown }[]) =>
    ((call: Parameters<typeof enqueueForRunner>[0]) => {
      log.push({ callId: call.callId ?? "", tool: call.tool, timeoutMs: call.timeoutMs ?? 0, labels: (call.args as { labels?: unknown })?.labels });
      void call;
      return Promise.reject(new RemoteCallError("timeout", `远程调用 ${call.callId}（${call.tool}）超时未回传`));
    }) as typeof enqueueForRunner;

  test("超时 → attempts+1 回 pending 自动重派；预算（缺省 2）耗尽 → expired 终态；下发参数口径正确", async () => {
    const pushes: { callId: string; tool: string; timeoutMs: number; labels: unknown }[] = [];
    const t = enq("TK-TIMEOUT", { labels: ["bash", "mvn"] });
    dispatchTick({ env: ENV_ON, enqueue: timeoutStub(pushes), runners: fakeRunners });
    await flush();
    expect(t.state).toBe("pending"); // 第 1 次回收 → 自动重派
    expect(t.attempts).toBe(1);
    expect(t.lastError).toContain("自动重派");
    expect(t.callId).toBeUndefined(); // 回收清在途句柄
    expect(t.holder).toBeUndefined();
    // 下发参数：tool=首标签 / 缺省超时 900s / callId 与 task 一一对应 / 载荷带 labels
    expect(pushes[0]).toMatchObject({ tool: "bash", timeoutMs: 900_000 });
    expect(pushes[0]!.callId).toBe(`c-${t.id.slice(2)}`);
    expect(pushes[0]!.labels).toEqual(["bash", "mvn"]);
    // 第二次下发再超时 → 预算耗尽 → expired 终态（锁释放）
    dispatchTick({ env: ENV_ON, enqueue: timeoutStub(pushes), runners: fakeRunners });
    await flush();
    expect(t.state).toBe("expired");
    expect(t.attempts).toBe(2);
    expect(t.lastError).toContain("人工 requeue");
    expect(queueSnapshot().counts.expired).toBe(1);
    // expired 终态释放锁 → 可重新入队（单持有者约束解除）
    expect(() => enq("TK-TIMEOUT", {})).not.toThrow();
  });

  test("DISPATCH_MAX_ATTEMPTS=1：首派超时即 expired（不自动重派）", async () => {
    const stub = ((call: Parameters<typeof enqueueForRunner>[0]) =>
      Promise.reject(new RemoteCallError("timeout", "超时"))) as typeof enqueueForRunner;
    const t = enq("TK-BUDGET1", {});
    dispatchTick({ env: { ...ENV_ON, DISPATCH_MAX_ATTEMPTS: "1" }, enqueue: stub, runners: fakeRunners });
    await flush();
    expect(t.state).toBe("expired");
    expect(t.attempts).toBe(1);
  });

  test("no-runner 回收不烧预算（没真正出发，原地回 pending 等下一拍）", async () => {
    const stub = ((call: Parameters<typeof enqueueForRunner>[0]) => {
      void call;
      return Promise.reject(new RemoteCallError("no-runner", "工具 bash 当前无在线 runner 承接"));
    }) as typeof enqueueForRunner;
    const t = enq("TK-NR", {});
    dispatchTick({ env: ENV_ON, enqueue: stub, runners: fakeRunners });
    await flush();
    expect(t.state).toBe("pending");
    expect(t.attempts).toBe(0); // 预算未烧
    expect(t.lastError).toContain("无在线 runner");
  });
});

describe("requeueDispatch（终态重派）", () => {
  test("done → pending（预算重置、持有者/结果清空、锁重占）", () => {
    const t = enq("TK-RQ", {});
    t.state = "done"; // 直接构造终态（结算路径已有专项测试）
    t.result = "旧结果";
    t.holder = "old-runner";
    const rq = requeueDispatch("TK-RQ");
    expect(rq.id).toBe(t.id);
    expect(rq.state).toBe("pending");
    expect(rq.attempts).toBe(0);
    expect(rq.result).toBeUndefined();
    expect(rq.holder).toBeUndefined();
    // 重占锁：再次入队同票同阶段 → locked
    expect(() => enq("TK-RQ", {})).toThrow(DispatchError);
  });

  test("在途（pending/dispatched/running）→ in-flight 拒绝；无记录 → unknown-task", () => {
    enq("TK-FLY", {});
    try { requeueDispatch("TK-FLY"); throw new Error("应当拒绝"); } catch (e) {
      expect((e as DispatchError).code).toBe("in-flight");
    }
    expect(() => requeueDispatch("TK-NO-RECORD")).toThrow(/无派发记录/);
    expect(() => requeueDispatch("")).toThrow(DispatchError);
  });
});

describe("startDispatchLoop / stopDispatchLoop（节拍器）", () => {
  test("防重复拉起；stop 后可再拉；tick 异常不外抛", () => {
    expect(startDispatchLoop(ENV_ON)).toBe(true);
    expect(startDispatchLoop(ENV_ON)).toBe(false); // 已在跑
    stopDispatchLoop();
    expect(startDispatchLoop(ENV_ON)).toBe(true); // stop 后可再拉
    stopDispatchLoop();
    expect(queueSnapshot().entries).toEqual([]); // 空队列照常扫（不抛）
  });
});

describe("queueSnapshot（看板数据）", () => {
  test("counts 全态统计 + 在途优先排序 + key 粒度为 票:阶段", () => {
    enq("TK-SNAP-1", {});                       // pending
    const d = enq("TK-SNAP-2", { stage: "done" });
    d.state = "dispatched";
    const r = enq("TK-SNAP-3");
    r.state = "running";
    r.holder = "who";
    enq("TK-SNAP-4").state = "failed";
    const snap = queueSnapshot();
    expect(snap.counts).toEqual({ pending: 1, dispatched: 1, running: 1, done: 0, failed: 1, expired: 0 });
    expect(snap.activeCount).toBe(3);
    expect(snap.entries.every((e) => typeof e.key === "string" && e.key.includes(":"))).toBe(true);
    expect(snap.entries.find((e) => e.ticketId === "TK-SNAP-3")?.holder).toBe("who");
    // 在途在前，终态在后
    const firstTerminal = snap.entries.findIndex((e) => !["pending", "dispatched", "running"].includes(e.state));
    expect(snap.entries.slice(0, firstTerminal).every((e) => ["pending", "dispatched", "running"].includes(e.state))).toBe(true);
  });
});

describe("DispatchDeps 注入面", () => {
  test("runners/status 可注入替身（tick 不读真实 runners.json）", () => {
    const t = enq("TK-INJ", {});
    const runners = (() => [{ id: "r-x", name: "fake-runner", capabilities: ["bash"], lastSeen: 0, online: true }]) as unknown as DispatchDeps["runners"];
    const status = (callId: string) => (callId ? { state: "leased" as const, leasedTo: "r-x" } : null);
    // enqueue 替身直接落 dispatched 状态由 pushTask 完成——这里用替身 enqueue 返回 pending promise（track 防 unhandled）
    const stub = ((call: Parameters<typeof enqueueForRunner>[0]) => new Promise<never>(() => { void call; })) as typeof enqueueForRunner;
    dispatchTick({ env: ENV_ON, enqueue: stub, runners, status }); // 第一拍：pending → dispatched
    dispatchTick({ env: ENV_ON, enqueue: stub, runners, status }); // 第二拍：租约观测 → running
    expect(t.state).toBe("running");
    expect(t.holder).toBe("fake-runner"); // leasedTo 经注入的 runners 映射成名字
    void track(new Promise(() => {}));
  });
});
