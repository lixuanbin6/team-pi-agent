// runner-hub.test.ts — 模式 C H1：runner 注册表（注册/复注册换 token/心跳在线判定/吊销/脱敏/600/原子写）
// 全部走 opts.file 注入临时文件 + opts.now 注入时钟，不碰真实 WF_ROOT/runners.json。
import { describe, expect, test, afterEach } from "bun:test";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  registerRunner, heartbeatRunner, listRunners, revokeRunner, onlineRunnerFor, runnerOnlineById,
  runnerRouteEnabled, HEARTBEAT_INTERVAL_MS, ONLINE_WINDOW_MS,
  enqueueForRunner, pollForRunner, resultForRunner, __resetRunnerQueueForTest, remoteCallStatus,
} from "./runner-hub";

const DIR = join(import.meta.dir, ".ekko-tmp", "runner-hub-test");
const FILE = join(DIR, "runners.json");
const opts = (now?: number) => ({ file: FILE, ...(now !== undefined ? { now } : {}) });

const T0 = 1_767_225_600_000; // 固定基准时刻（2026-01-01 附近，任意确定值）

afterEach(() => { rmSync(DIR, { recursive: true, force: true }); });

describe("registerRunner（注册）", () => {
  test("新名注册：签发 id + 48 位 hex token，条目落盘且即视为在线（注册=一次心跳）", () => {
    const { runnerId, token } = registerRunner("lixb-mbp", ["bash", "read", "browser_open"], { ...opts(T0), nets: ["10.9.0.0/16"] });
    expect(runnerId).toMatch(/^r-[0-9a-f]{8}$/);
    expect(token).toMatch(/^[0-9a-f]{48}$/); // openssl rand -hex 24 同款
    const list = listRunners(opts(T0 + 1));
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("lixb-mbp");
    expect(list[0].online).toBe(true);
    expect(list[0].capabilities).toEqual(["bash", "read", "browser_open"]);
    expect(list[0].nets).toEqual(["10.9.0.0/16"]);
  });

  test("同名复注册：id 不变、token 换新、能力与网段刷新", () => {
    const first = registerRunner("lixb-mbp", ["bash"], opts(T0));
    const second = registerRunner("lixb-mbp", ["bash", "dbx_execute_query"], opts(T0 + 1000));
    expect(second.runnerId).toBe(first.runnerId);
    expect(second.token).not.toBe(first.token);
    const list = listRunners(opts(T0 + 1001));
    expect(list[0].capabilities).toEqual(["bash", "dbx_execute_query"]); // 能力刷新（旧清单不残留）
    expect(list[0].nets).toBeUndefined(); // 复注册未带 nets → 清空
    // 旧 token 已失效（被新 token 顶掉）
    expect(heartbeatRunner(first.runnerId, first.token, opts(T0 + 1002)).ok).toBe(false);
    expect(heartbeatRunner(first.runnerId, second.token, opts(T0 + 1002)).ok).toBe(true);
  });

  test("非法名（空/超长/特殊字符）→ throw 明确错误", () => {
    expect(() => registerRunner("", [], opts())).toThrow(/非法 runner 名/);
    expect(() => registerRunner("has space", [], opts())).toThrow(/非法 runner 名/);
    expect(() => registerRunner("-lead", [], opts())).toThrow(/非法 runner 名/); // 字母数字开头
    expect(() => registerRunner("x".repeat(33), [], opts())).toThrow(/非法 runner 名/);
  });

  test("能力清单归一：trim/去空/去重保序", () => {
    registerRunner("r1", [" bash ", "bash", "", "read"], opts(T0));
    expect(listRunners(opts(T0))[0].capabilities).toEqual(["bash", "read"]);
  });
});

describe("heartbeatRunner（心跳与在线判定）", () => {
  test("正确 id+token → ok + intervalMs=30000，lastSeen 刷新", () => {
    const { runnerId, token } = registerRunner("hb-runner", ["bash"], opts(T0));
    const res = heartbeatRunner(runnerId, token, opts(T0 + 30_000));
    expect(res).toEqual({ ok: true, intervalMs: HEARTBEAT_INTERVAL_MS });
    expect(listRunners(opts(T0 + 60_000))[0].online).toBe(true); // 60s 前刚续过（30s 心跳节奏内）
  });

  test("未知 id / 错 token → ok:false（同口径，不泄露存在性）；心跳不改变在线判定基准以外的状态", () => {
    const { runnerId, token } = registerRunner("hb-runner2", ["bash"], opts(T0));
    expect(heartbeatRunner("r-nonexistent", token, opts()).ok).toBe(false);
    expect(heartbeatRunner(runnerId, "f".repeat(48), opts()).ok).toBe(false);
    expect(heartbeatRunner(runnerId, "", opts()).ok).toBe(false);
  });

  test("在线窗口：lastSeen 距今 <90s 在线；超窗离线；离线后心跳复活", () => {
    const { runnerId, token } = registerRunner("window-runner", ["bash"], opts(T0));
    expect(listRunners(opts(T0 + ONLINE_WINDOW_MS - 1))[0].online).toBe(true);
    expect(listRunners(opts(T0 + ONLINE_WINDOW_MS))[0].online).toBe(false); // 90s 整 = 离线
    heartbeatRunner(runnerId, token, opts(T0 + 200_000)); // 离线期间恢复心跳
    expect(listRunners(opts(T0 + 200_001))[0].online).toBe(true);
  });
});

describe("revokeRunner（吊销）", () => {
  test("吊销后 token 失效、列表不含；吊销不存在 → false", () => {
    const { runnerId, token } = registerRunner("gone-runner", ["bash"], opts(T0));
    expect(revokeRunner("gone-runner", opts())).toBe(true);
    expect(heartbeatRunner(runnerId, token, opts()).ok).toBe(false);
    expect(listRunners(opts())).toHaveLength(0);
    expect(revokeRunner("gone-runner", opts())).toBe(false);
    expect(revokeRunner("never-existed", opts())).toBe(false);
  });
});

describe("listRunners（脱敏）", () => {
  test("不回 token 字段；在线优先 + lastSeen 新→旧排序", () => {
    registerRunner("offline-one", ["bash"], opts(T0));
    registerRunner("online-one", ["read"], opts(T0 + 80_000)); // 心跳更晚
    const list = listRunners(opts(T0 + 100_000)); // 检查时刻：offline-one（最后心跳 T0）已超 90s 窗口离线
    expect(list.map((r) => r.name)).toEqual(["online-one", "offline-one"]); // 在线优先
    for (const r of list) expect((r as Record<string, unknown>).token).toBeUndefined();
    expect(list[0].online).toBe(true);
    expect(list[1].online).toBe(false);
  });
});

describe("onlineRunnerFor（H1 路由消费点）", () => {
  test("在线+声明 → 命中；仅离线声明 / 在线未声明 / 无人声明 → null", () => {
    registerRunner("cap-a", ["bash"], opts(T0));
    registerRunner("cap-b", ["bash", "dbx_execute_query"], opts(T0 + 10_000)); // 心跳更新
    // 多台命中 → 心跳最新的
    const hit = onlineRunnerFor("bash", opts(T0 + 20_000));
    expect(hit?.name).toBe("cap-b");
    expect(hit?.id).toMatch(/^r-/);
    expect(onlineRunnerFor("dbx_execute_query", opts(T0 + 20_000))?.name).toBe("cap-b");
    expect(onlineRunnerFor("browser_open", opts(T0 + 20_000))).toBeNull(); // 在线但无人声明
    // a 心跳过期（窗口 90s，a 最后心跳 T0）→ 只剩 b
    expect(onlineRunnerFor("bash", opts(T0 + 95_000))?.name).toBe("cap-b");
    // 全部离线
    expect(onlineRunnerFor("bash", opts(T0 + ONLINE_WINDOW_MS + 20_000))).toBeNull();
  });
});

describe("存储安全：600 权限 + 原子写", () => {
  test("runners.json 落盘权限 0600；无 .tmp 残留；坏 JSON 回落空表不炸", () => {
    mkdirSync(DIR, { recursive: true });
    // 预置坏文件 → 读回落空表
    writeFileSync(FILE, "{ broken");
    expect(listRunners(opts())).toEqual([]);
    registerRunner("sec-runner", ["bash"], opts(T0));
    const mode = statSync(FILE).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(existsSync(`${FILE}.tmp`)).toBe(false); // 原子替换后 tmp 不残留
    // 可正常读回
    expect(listRunners(opts())[0].name).toBe("sec-runner");
  });
});

describe("runnerRouteEnabled（灰度开关，同 dispatchEnabled 模式）", () => {
  test("默认关；TEAM_PI_RUNNER_ROUTE=1/true/on/yes 开", () => {
    expect(runnerRouteEnabled()).toBe(false);
    expect(runnerRouteEnabled({})).toBe(false);
    expect(runnerRouteEnabled({ TEAM_PI_RUNNER_ROUTE: "1" })).toBe(true);
    expect(runnerRouteEnabled({ TEAM_PI_RUNNER_ROUTE: "true" })).toBe(true);
    expect(runnerRouteEnabled({ TEAM_PI_RUNNER_ROUTE: " yes " })).toBe(true);
    expect(runnerRouteEnabled({ TEAM_PI_RUNNER_ROUTE: "0" })).toBe(false);
  });
});

describe("remoteCallStatus（H4 派发器租约观测）", () => {
  test("queued → poll 后 leased+leasedTo；结算/未知 → null", async () => {
    const { runnerId, token } = registerRunner("rcs-runner", ["bash"], { file: FILE });
    const p = enqueueForRunner({ callId: "c-rcs", tool: "bash", args: {} }, { file: FILE });
    p.catch(() => {}); // 防御：中途断言失败时不留 unhandled rejection
    expect(remoteCallStatus("c-rcs")).toEqual({ state: "queued" });
    pollForRunner(runnerId, token, { file: FILE }); // 领取即租约
    expect(remoteCallStatus("c-rcs")).toEqual({ state: "leased", leasedTo: runnerId });
    resultForRunner(runnerId, token, "c-rcs", { ok: true }, { file: FILE }); // 结算 → 摘除
    expect(remoteCallStatus("c-rcs")).toBeNull();
    expect(remoteCallStatus("c-unknown")).toBeNull();
    await p; // 已 resolve
  });
});

describe("钉定入队（pinnedRunnerId——项目归属路由，模式 C 本机模式）", () => {
  test("钉定到在线且声明能力的 runner：只有它能领，其他在线 runner poll 跳过（放回 FIFO）", async () => {
    const a = registerRunner("pin-a", ["bash"], { file: FILE, now: T0 });
    const b = registerRunner("pin-b", ["bash"], { file: FILE, now: T0 + 1 });
    const p = enqueueForRunner({ callId: "c-pin", tool: "bash", args: { command: "ls" }, pinnedRunnerId: a.runnerId }, { file: FILE, now: T0 + 2 });
    p.catch(() => {});
    // b poll：钉定给 a 的调用不可领（放回队列首，FIFO 不变）
    const pb = pollForRunner(b.runnerId, b.token, { file: FILE, now: T0 + 2 });
    expect(pb.ok && pb.calls.length === 0).toBe(true);
    expect(remoteCallStatus("c-pin")).toEqual({ state: "queued" });
    // a poll：领走
    const pa = pollForRunner(a.runnerId, a.token, { file: FILE, now: T0 + 3 });
    expect(pa.ok && pa.calls[0]?.callId).toBe("c-pin");
    resultForRunner(a.runnerId, a.token, "c-pin", { ok: true, result: "done" }, { file: FILE });
    await p;
  });

  test("钉定 runner 离线/未注册 → 入队即拒绝（no-runner）；未声明能力同口径", () => {
    const a = registerRunner("pin-off", ["bash"], { file: FILE, now: T0 });
    // 离线（超 90s 窗口）
    expect(enqueueForRunner({ tool: "bash", pinnedRunnerId: a.runnerId }, { file: FILE, now: T0 + 200_000 }))
      .rejects.toThrow(/离线或未注册/);
    // 未声明能力
    expect(enqueueForRunner({ tool: "read", pinnedRunnerId: a.runnerId }, { file: FILE, now: T0 + 1 }))
      .rejects.toThrow(/未声明能力 read/);
    // 未知 id
    expect(enqueueForRunner({ tool: "bash", pinnedRunnerId: "r-ghost" }, { file: FILE }))
      .rejects.toThrow(/离线或未注册/);
  });

  test("钉定 runner 在入队后掉线：queued 态也被惰性 sweep 回收（不用等 timeout）", async () => {
    const a = registerRunner("pin-drop", ["bash"], { file: FILE, now: T0 });
    const b = registerRunner("pin-drop-b", ["bash"], { file: FILE, now: T0 + 1 });
    const p = enqueueForRunner({ callId: "c-drop", tool: "bash", args: {}, pinnedRunnerId: a.runnerId }, { file: FILE, now: T0 + 2 });
    p.catch(() => {});
    // b poll 触发惰性 sweep（时钟已超 a 的 90s 在线窗口）：c-drop 被回收
    pollForRunner(b.runnerId, b.token, { file: FILE, now: T0 + 200_000 });
    await expect(p).rejects.toThrow(/钉定的 runner.*已离线，调用被回收/);
    expect(remoteCallStatus("c-drop")).toBeNull();
  });

  test("runnerOnlineById（路由守卫消费点）：在线派生 + 能力清单；未知 id → null；不回 token", () => {
    const a = registerRunner("pin-lookup", ["bash", "read"], { file: FILE, now: T0 });
    const st = runnerOnlineById(a.runnerId, { file: FILE, now: T0 + 1 });
    expect(st?.online).toBe(true);
    expect(st?.name).toBe("pin-lookup");
    expect(st?.capabilities).toEqual(["bash", "read"]);
    expect((st as any)?.token).toBeUndefined();
    expect(runnerOnlineById("r-ghost", { file: FILE })).toBeNull();
  });
});
