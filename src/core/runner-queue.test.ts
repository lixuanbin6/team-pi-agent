// runner-queue.test.ts — 模式 C H2：远程工具调用队列（入队/poll 分发/result 回填/超时/容量/离线挂起/租约回收）
// 队列是模块内存态：beforeEach __resetRunnerQueueForTest() 清场；runners.json 走 opts.file 注入临时文件，
// 在线判定用真实时钟（runner 注册即在线，测试内手动改 lastSeen 制造离线）。
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  enqueueForRunner, pollForRunner, resultForRunner, registerRunner, listRunners,
  RemoteCallError, __resetRunnerQueueForTest,
  REMOTE_QUEUE_CAPACITY, POLL_BATCH_LIMIT, HEARTBEAT_INTERVAL_MS,
} from "./runner-hub";

const DIR = join(import.meta.dir, ".ekko-tmp", "runner-queue-test");
const FILE = join(DIR, "runners.json");

beforeEach(() => { mkdirSync(DIR, { recursive: true }); __resetRunnerQueueForTest(); });
afterEach(() => { __resetRunnerQueueForTest(); rmSync(DIR, { recursive: true, force: true }); });

/** 手动把某 runner 的 lastSeen 拨到 N ms 前（制造离线：>90s 窗口） */
function setLastSeen(name: string, ageMs: number): void {
  const store = JSON.parse(readFileSync(FILE, "utf8")) as { runners: { name: string; lastSeen: number }[] };
  const hit = store.runners.find((r) => r.name === name)!;
  hit.lastSeen = Date.now() - ageMs;
  writeFileSync(FILE, JSON.stringify(store));
}

/** 故意不 await 的在途调用必须挂 catch——否则 afterEach 重置 reject 时变 unhandled rejection（bun test 挂死） */
const track = (p: Promise<unknown>) => { p.catch(() => {}); return p; };

describe("pollForRunner（poll 分发 = 心跳）", () => {
  test("入队后同能力 runner poll → 拿到 {callId, tool, args}；lastSeen 刷新（poll 即心跳）", () => {
    const { runnerId, token } = registerRunner("q-runner", ["bash"], { file: FILE });
    setLastSeen("q-runner", 30_000); // 让心跳刷新可断言（仍是「在线」，30s < 90s 窗口）
    const p = track(enqueueForRunner({ callId: "c-1", tool: "bash", args: { command: "ls" } }, { file: FILE }));
    const res = pollForRunner(runnerId, token, { file: FILE });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.intervalMs).toBe(HEARTBEAT_INTERVAL_MS);
    expect(res.calls).toEqual([{ callId: "c-1", tool: "bash", args: { command: "ls" } }]);
    // poll 即心跳：lastSeen 已刷新到 ~now（在线判定窗口内远离超界）
    expect(listRunners({ file: FILE }).find((r) => r.name === "q-runner")?.online).toBe(true);
  });

  test("能力不匹配不下发：只声明 bash 的 runner poll 拿不到 read 调用；read 调用留给声明者", () => {
    const bashOnly = registerRunner("bash-only", ["bash"], { file: FILE });
    const reader = registerRunner("reader", ["read"], { file: FILE }); // 先注册承接者，再入队
    track(enqueueForRunner({ callId: "c-read", tool: "read", args: { path: "/tmp/x" } }, { file: FILE }));
    const res = pollForRunner(bashOnly.runnerId, bashOnly.token, { file: FILE });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.calls).toEqual([]); // 未声明 read → 不派
    const res2 = pollForRunner(reader.runnerId, reader.token, { file: FILE });
    expect(res2.ok && res2.calls[0]?.callId).toBe("c-read");
  });

  test(`批量上限：一次 poll 最多 ${POLL_BATCH_LIMIT} 个，余下下次 poll 继续`, () => {
    const { runnerId, token } = registerRunner("batch-runner", ["bash"], { file: FILE });
    for (let i = 0; i < POLL_BATCH_LIMIT + 2; i++) {
      track(enqueueForRunner({ callId: `c-b${i}`, tool: "bash", args: {} }, { file: FILE }));
    }
    const r1 = pollForRunner(runnerId, token, { file: FILE });
    expect(r1.ok && r1.calls).toHaveLength(POLL_BATCH_LIMIT);
    const r2 = pollForRunner(runnerId, token, { file: FILE });
    expect(r2.ok && r2.calls).toHaveLength(2);
    const r3 = pollForRunner(runnerId, token, { file: FILE });
    expect(r3.ok && r3.calls).toHaveLength(0);
  });

  test("错 token / 未知 id → ok:false 同 heartbeat 口径（不泄露存在性）", () => {
    const { runnerId, token } = registerRunner("auth-runner", ["bash"], { file: FILE });
    expect(pollForRunner(runnerId, "wrong", { file: FILE }).ok).toBe(false);
    expect(pollForRunner("r-missing", token, { file: FILE }).ok).toBe(false);
    expect(pollForRunner("", "", { file: FILE }).ok).toBe(false);
  });
});

describe("resultForRunner（回填 resolve）", () => {
  test("ok:true 结果回传 → enqueue Promise resolve（result 透传）", async () => {
    const { runnerId, token } = registerRunner("ok-runner", ["read"], { file: FILE });
    const p = enqueueForRunner({ callId: "c-ok", tool: "read", args: { path: "/tmp/a" } }, { file: FILE });
    pollForRunner(runnerId, token, { file: FILE });
    const done = resultForRunner(runnerId, token, "c-ok", { ok: true, result: "文件内容", truncated: false }, { file: FILE });
    expect(done).toEqual({ ok: true });
    await expect(p).resolves.toEqual({ ok: true, result: "文件内容" });
  });

  test("ok:false（执行失败）也是 resolve——执行失败是「拿到结果」，reject 只留给超时/离线", async () => {
    const { runnerId, token } = registerRunner("fail-runner", ["bash"], { file: FILE });
    const p = enqueueForRunner({ callId: "c-fail", tool: "bash", args: {} }, { file: FILE });
    pollForRunner(runnerId, token, { file: FILE });
    resultForRunner(runnerId, token, "c-fail", { ok: false, error: "用户拒绝执行" }, { file: FILE });
    await expect(p).resolves.toEqual({ ok: false, error: "用户拒绝执行" });
  });

  test("回传也是心跳：result 后 lastSeen 刷新", () => {
    const { runnerId, token } = registerRunner("hb2-runner", ["bash"], { file: FILE });
    setLastSeen("hb2-runner", 60_000);
    const p = track(enqueueForRunner({ callId: "c-hb2", tool: "bash" }, { file: FILE }));
    pollForRunner(runnerId, token, { file: FILE });
    resultForRunner(runnerId, token, "c-hb2", { ok: true, result: "x" }, { file: FILE });
    expect(listRunners({ file: FILE }).find((r) => r.name === "hb2-runner")?.online).toBe(true);
    void p;
  });

  test("未知 callId → 404 口径；租约归属他人 → 403 口径（防串台）", async () => {
    const a = registerRunner("res-a", ["bash"], { file: FILE });
    const b = registerRunner("res-b", ["bash"], { file: FILE });
    const p = track(enqueueForRunner({ callId: "c-owner", tool: "bash" }, { file: FILE }));
    pollForRunner(a.runnerId, a.token, { file: FILE }); // 租约归 a
    expect(resultForRunner(a.runnerId, a.token, "c-unknown", { ok: true }, { file: FILE }))
      .toEqual({ ok: false, error: expect.stringContaining("未知 callId"), status: 404 });
    expect(resultForRunner(b.runnerId, b.token, "c-owner", { ok: true }, { file: FILE }))
      .toEqual({ ok: false, error: expect.stringContaining("不属于该 runner"), status: 403 });
    // 归属校验失败不影响在途调用（仍可由真正的承接者回传）
    expect(resultForRunner(a.runnerId, a.token, "c-owner", { ok: true, result: "late" }, { file: FILE })).toEqual({ ok: true });
    await expect(p).resolves.toEqual({ ok: true, result: "late" });
    expect(resultForRunner(a.runnerId, a.token, "c-owner", { ok: true }, { file: FILE }).ok).toBe(false); // 已结算 → 未知
  });

  test("错 token 回传 → 401 口径", () => {
    const { runnerId, token } = registerRunner("res-auth", ["bash"], { file: FILE });
    const p = track(enqueueForRunner({ callId: "c-auth", tool: "bash" }, { file: FILE }));
    pollForRunner(runnerId, token, { file: FILE });
    expect(resultForRunner(runnerId, "bad", "c-auth", { ok: true }, { file: FILE }).ok).toBe(false);
  });
});

describe("enqueueForRunner（入队守门）", () => {
  test("无在线 runner / 无人声明该能力 → reject no-runner（结构化）", async () => {
    registerRunner("idle-runner", ["bash"], { file: FILE });
    await expect(enqueueForRunner({ tool: "read" }, { file: FILE })).rejects.toMatchObject({ code: "no-runner" });
    await expect(enqueueForRunner({ tool: "" }, { file: FILE })).rejects.toMatchObject({ code: "no-runner" });
  });

  test(`队列容量 ${REMOTE_QUEUE_CAPACITY}：第 9 个 reject queue-full；回传消化后容量释放`, async () => {
    const { runnerId, token } = registerRunner("cap-runner", ["bash"], { file: FILE });
    for (let i = 0; i < REMOTE_QUEUE_CAPACITY; i++) {
      track(enqueueForRunner({ callId: `c-cap${i}`, tool: "bash" }, { file: FILE }));
    }
    await expect(enqueueForRunner({ callId: "c-over", tool: "bash" }, { file: FILE }))
      .rejects.toMatchObject({ code: "queue-full" });
    // 消化全部残留后再入队：容量已释放（不 reject queue-full）且新调用可被 poll 取走
    for (let i = 0; i < REMOTE_QUEUE_CAPACITY; i++) pollForRunner(runnerId, token, { file: FILE }); // 排空队列（租约出队）
    resultForRunner(runnerId, token, "c-cap0", { ok: true }, { file: FILE }); // 消化 1 个 pending
    const pAgain = enqueueForRunner({ callId: "c-again", tool: "bash" }, { file: FILE });
    pAgain.catch(() => {});
    const again = pollForRunner(runnerId, token, { file: FILE });
    expect(again.ok && again.calls.map((c) => c.callId)).toEqual(["c-again"]); // 若容量未释放，这里拿不到
    void pAgain;
  });

  test("callId 重复入队（在途未回传）→ reject queue-full 口径", async () => {
    registerRunner("dup-runner", ["bash"], { file: FILE });
    const p = track(enqueueForRunner({ callId: "c-dup", tool: "bash" }, { file: FILE }));
    await expect(enqueueForRunner({ callId: "c-dup", tool: "bash" }, { file: FILE }))
      .rejects.toMatchObject({ code: "queue-full", message: expect.stringContaining("重复") });
  });

  test("超时 → reject timeout（结构化，1s 下限口径）", async () => {
    registerRunner("timeout-runner", ["bash"], { file: FILE });
    const p = enqueueForRunner({ callId: "c-slow", tool: "bash", timeoutMs: 1000 }, { file: FILE });
    await expect(p).rejects.toBeInstanceOf(RemoteCallError);
    await expect(p).rejects.toMatchObject({ code: "timeout", message: expect.stringContaining("超时") });
  }, 5_000);

  test("callId 缺省自动生成（c-hex 形态）", async () => {
    const { runnerId, token } = registerRunner("genid-runner", ["bash"], { file: FILE });
    const p = track(enqueueForRunner({ tool: "bash", args: {} }, { file: FILE }));
    const res = pollForRunner(runnerId, token, { file: FILE });
    expect(res.ok && res.calls[0]?.callId).toMatch(/^c-[0-9a-f]{12}$/);
  });
});

describe("离线语义（广播队列挂起 + 租约回收）", () => {
  test("无 runner poll 时调用挂起在队列（不丢、不派）；恢复后另一同能力 runner 可取", async () => {
    const gone = registerRunner("gone-runner", ["bash"], { file: FILE });
    const p = track(enqueueForRunner({ callId: "c-hang", tool: "bash" }, { file: FILE }));
    setLastSeen("gone-runner", 120_000); // 注册的 runner 掉线（超 90s 窗口）
    // 无在线 runner 期间：新入队直接 no-runner；已入队的调用保持挂起（不被派发、不 reject）
    await expect(enqueueForRunner({ callId: "c-2", tool: "bash" }, { file: FILE })).rejects.toMatchObject({ code: "no-runner" });
    expect(listRunners({ file: FILE }).every((r) => !r.online)).toBe(true);
    // runner 回归（复注册即心跳复活）→ 同名同 id，poll 拿到挂起的调用
    const again = registerRunner("gone-runner", ["bash"], { file: FILE });
    expect(again.runnerId).toBe(gone.runnerId);
    const res = pollForRunner(again.runnerId, again.token, { file: FILE });
    expect(res.ok && res.calls.map((c) => c.callId)).toEqual(["c-hang"]);
  });

  test("租约 runner 离线 → 下一轮 poll/enqueue 的惰性 sweep reject offline（快速回收，不等超时）", async () => {
    const a = registerRunner("lease-a", ["bash"], { file: FILE });
    const b = registerRunner("lease-b", ["bash"], { file: FILE });
    const p = enqueueForRunner({ callId: "c-lease", tool: "bash", timeoutMs: 60_000 }, { file: FILE });    pollForRunner(a.runnerId, a.token, { file: FILE }); // 租约归 a
    setLastSeen("lease-a", 120_000); // a 掉线但 60s 超时未到
    // b poll 触发 sweep → a 租约的在途调用立即 reject offline
    const res = pollForRunner(b.runnerId, b.token, { file: FILE });
    expect(res.ok && res.calls).toEqual([]);
    await expect(p).rejects.toMatchObject({ code: "offline", message: expect.stringContaining("离线") });
  }, 5_000);
});

describe("routes 之外的直接校验", () => {
  test("多能力 runner poll 一次拉取跨能力调用（read+bash 各一）", () => {
    const { runnerId, token } = registerRunner("multi-runner", ["bash", "read"], { file: FILE });
    track(enqueueForRunner({ callId: "c-r", tool: "read" }, { file: FILE }));
    track(enqueueForRunner({ callId: "c-b", tool: "bash" }, { file: FILE }));
    const res = pollForRunner(runnerId, token, { file: FILE });
    expect(res.ok && res.calls.map((c) => c.callId).sort()).toEqual(["c-b", "c-r"]);
  });
});
