// provider-pool.test.ts — D4：直接测真实的并发闸（src/provider-pool.ts，core/agent.ts 的 withAgentSlot 是它的薄包装）
//
// 回归背景：以前 src/concurrency.test.ts 测的是一份手抄的内联拷贝，不是真身。真身从未被直接测过。
// 这个文件断言的是真身的【实际行为】，包括那些看起来不理想但被调用方依赖的既有语义
// （例如「fn 失败 → 落定成 fulfilled，值是失败 reason」）。改语义之前先改这里的用例，让改动是知情的。
//
// 写法：用「门闩」（手动 resolve 的 deferred）精确控制每个任务何时结束，不靠 setTimeout 猜时序。
import { describe, expect, test } from "bun:test";
import { ProviderPool, parseConcurrency } from "./provider-pool";

function latch<T = void>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
/** 推进若干个宏任务，让 promise 链上的 finally / 下一个任务的启动都跑完 */
const settle = async (n = 5) => { for (let i = 0; i < n; i++) await tick(); };

describe("ProviderPool：容量", () => {
  test("有空位立即执行；超出容量的进入等待队列，不启动", async () => {
    const pool = new ProviderPool({ maxConcurrent: 2 });
    const gates = Array.from({ length: 4 }, () => latch());
    let started = 0;
    const jobs = gates.map((g, i) => pool.acquire("zai", async () => { started++; await g.promise; return i; }, `k${i}`));
    await settle();
    expect(started).toBe(2);                      // 只有前两个启动
    expect(pool.snapshot()).toEqual({ slots: { used: 2, max: 2 }, waiters: 2 });
    gates[0].resolve(); gates[1].resolve(); gates[2].resolve(); gates[3].resolve();
    expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3]);
    expect(pool.snapshot()).toEqual({ slots: { used: 0, max: 2 }, waiters: 0 });
  });

  test("峰值并发不超过容量（确实并行，不是退化成串行）", async () => {
    const pool = new ProviderPool({ maxConcurrent: 3 });
    let inFlight = 0, peak = 0;
    const job = async () => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 8)); inFlight--; };
    await Promise.all(Array.from({ length: 9 }, () => pool.acquire("zai", job)));
    expect(peak).toBe(3);
    expect(pool.used()).toBe(0);
  });

  test("容量向下取整", () => {
    expect(new ProviderPool({ maxConcurrent: 2.7 }).snapshot().slots.max).toBe(2);
  });

  test("非法容量：构造即抛（不让一个坏配置变成「永远排队」）", () => {
    for (const bad of [0, -1, NaN, Infinity]) {
      expect(() => new ProviderPool({ maxConcurrent: bad })).toThrow(/maxConcurrent/);
    }
  });
});

describe("ProviderPool：按供应商隔离", () => {
  test("zai 满员时，别的供应商照跑", async () => {
    const pool = new ProviderPool({ maxConcurrent: 1 });
    const hold = latch();
    let otherRan = false;
    const a = pool.acquire("zai", () => hold.promise);                // 占住 zai 的唯一槽位
    const b = pool.acquire("other", async () => { otherRan = true; }); // other 有自己的池
    await settle();
    expect(otherRan).toBe(true);
    expect(pool.inFlightOf("zai")).toBe(1);
    expect(pool.inFlightOf("other")).toBe(0);
    hold.resolve();
    await Promise.all([a, b]);
  });
});

describe("ProviderPool：失败路径", () => {
  test("【既有语义】fn 失败 → promise 落定成 fulfilled，值是失败的 reason（await 它不会 throw）", async () => {
    // 这是抽取前就有的行为（then(res, res)），8 个调用点都按它工作。要改成「失败就 reject」属于单独的行为变更。
    const pool = new ProviderPool({ maxConcurrent: 1 });
    const boom = new Error("模型 500");
    const got = pool.acquire<Error>("zai", async (): Promise<Error> => { throw boom; });
    await expect(got).resolves.toBe(boom);
  });

  test("fn 失败后槽位已释放：下一个任务能立刻启动", async () => {
    const pool = new ProviderPool({ maxConcurrent: 1 });
    await pool.acquire("zai", async () => { throw new Error("boom"); });
    await settle();
    expect(pool.used()).toBe(0);
    await expect(pool.acquire("zai", () => Promise.reject(new Error("r")))).resolves.toMatchObject({ message: "r" });
    await settle();
    expect(pool.snapshot()).toEqual({ slots: { used: 0, max: 1 }, waiters: 0 });
    await expect(pool.acquire("zai", async () => "ok")).resolves.toBe("ok");
  });

  test("等待中的任务失败：槽位释放、再下一个被唤醒并拿到自己的结果", async () => {
    const pool = new ProviderPool({ maxConcurrent: 1 });
    const hold = latch();
    const a = pool.acquire("zai", () => hold.promise);
    const bFail = pool.acquire("zai", async () => { throw new Error("b failed"); }, "kb");
    const c = pool.acquire("zai", async () => "c ok", "kc");
    await settle();
    expect(pool.waiterCount).toBe(2);
    hold.resolve();
    await a;
    await expect(bFail).resolves.toMatchObject({ message: "b failed" });
    await expect(c).resolves.toBe("c ok");
    expect(pool.snapshot()).toEqual({ slots: { used: 0, max: 1 }, waiters: 0 });
  });

  test("fn 同步抛出（不返回 promise）：调用方拿到失败 reason，且槽位不泄漏（原实现此处永久占位）", async () => {
    // 回归：原实现里 fn() 一同步抛，.then/.finally 链根本没建立 → 该供应商的池永久少一个容量，
    // 容量为 1 时直接瘫痪到内核重启。触发形态真实存在：() => session!.prompt(...) 在 session 为空时。
    const pool = new ProviderPool({ maxConcurrent: 1 });
    const syncErr = new Error("sync throw");
    const got = pool.acquire("zai", (() => { throw syncErr; }) as unknown as () => Promise<void>);
    // 类型上这是 Promise<void>，运行时值却是 Error——既有语义在类型上就是不可见的，所以先转 unknown 再比较
    await expect(got as unknown).resolves.toBe(syncErr);      // 既有语义：失败 reason 作为值
    await settle();
    expect(pool.snapshot()).toEqual({ slots: { used: 0, max: 1 }, waiters: 0 }); // 修掉的就是这一行
    let ran = false;
    void pool.acquire("zai", async () => { ran = true; });
    await settle();
    expect(ran).toBe(true);                        // 池还能用
  });

  test("排队中的任务同步抛出：同样不占着槽位不放", async () => {
    const pool = new ProviderPool({ maxConcurrent: 1 });
    const hold = latch();
    const a = pool.acquire("zai", () => hold.promise);
    const b = pool.acquire("zai", (() => { throw new Error("queued sync"); }) as unknown as () => Promise<void>, "kb");
    let ranC = false;
    const c = pool.acquire("zai", async () => { ranC = true; }, "kc");
    await settle();
    hold.resolve();
    await a; await b; await c;
    await settle();
    expect(ranC).toBe(true);
    expect(pool.snapshot()).toEqual({ slots: { used: 0, max: 1 }, waiters: 0 });
  });
});

describe("ProviderPool：队列顺序与事件", () => {
  test("FIFO：同一供应商内先来的先被服务", async () => {
    const pool = new ProviderPool({ maxConcurrent: 1 });
    const order: number[] = [];
    const hold = latch();
    const jobs = [pool.acquire("zai", () => hold.promise)];
    for (let i = 1; i <= 4; i++) jobs.push(pool.acquire("zai", async () => { order.push(i); }, `k${i}`));
    await settle();
    hold.resolve();
    await Promise.all(jobs);
    expect(order).toEqual([1, 2, 3, 4]);
  });

  test("队首的池还满着时，后面别的供应商的等待者可以先被唤醒", async () => {
    const pool = new ProviderPool({ maxConcurrent: 1 });
    const holdA = latch();
    const a = pool.acquire("A", () => holdA.promise);              // A 满
    const queuedA = pool.acquire("A", async () => "A2", "ka");     // 队首：A 的，暂时进不来
    let bRan = false;
    const b = pool.acquire("B", async () => { bRan = true; }, "kb"); // 队 second：B 有空位
    await settle();
    expect(bRan).toBe(true);                                       // B 的等待者不必等 A
    expect(pool.waiterCount).toBe(1);
    holdA.resolve();
    await Promise.all([a, queuedA, b]);
  });

  test("不会饿死：一次只唤醒一个，但队列最终被排空（多供应商混合）", async () => {
    const pool = new ProviderPool({ maxConcurrent: 1 });
    const done: string[] = [];
    const n = 12;
    const jobs = Array.from({ length: n }, (_, i) => pool.acquire(["A", "B", "C"][i % 3], async () => { await tick(); done.push(`${i}`); }));
    await Promise.all(jobs);
    expect(done).toHaveLength(n);
    expect(pool.snapshot()).toEqual({ slots: { used: 0, max: 1 }, waiters: 0 });
  });

  test("事件：入队位置从 1 起；每个任务启动时回调一次；没有 key 的任务不产生事件", async () => {
    const started: string[] = [];
    const queued: [string, number][] = [];
    const pool = new ProviderPool({ maxConcurrent: 1, onStart: (k) => started.push(k), onQueue: (k, p) => queued.push([k, p]) });
    const hold = latch();
    const named = ["a", "b", "c", "d"].map((k) => pool.acquire("zai", async () => { await hold.promise; return k; }, k));
    await settle();
    expect(started).toEqual(["a"]);              // a 立即启动，不产生 queue 事件
    expect(queued).toEqual([["b", 1], ["c", 2], ["d", 3]]);
    hold.resolve();
    await Promise.all(named);
    expect(started).toEqual(["a", "b", "c", "d"]);
    // 无 key：既不 onStart 也不 onQueue
    const hold2 = latch();
    const anon = [pool.acquire("zai", () => hold2.promise), pool.acquire("zai", () => hold2.promise)];
    await settle();
    hold2.resolve();
    await Promise.all(anon);
    expect(started).toEqual(["a", "b", "c", "d"]);
    expect(queued).toEqual([["b", 1], ["c", 2], ["d", 3]]);
  });

  test("在飞数归零后条目保留为 0（与抽取前一致）", async () => {
    const pool = new ProviderPool({ maxConcurrent: 2 });
    await pool.acquire("zai", async () => 1);
    await settle();
    expect(pool.inFlightOf("zai")).toBe(0);
    expect(pool.used()).toBe(0);
  });
});

describe("parseConcurrency：AGENT_MAX_CONCURRENT 的取值", () => {
  test("合法值原样使用（向下取整），无告警", () => {
    expect(parseConcurrency("4")).toEqual({ max: 4, warning: null });
    expect(parseConcurrency("1")).toEqual({ max: 1, warning: null });
    expect(parseConcurrency(" 3 ")).toEqual({ max: 3, warning: null });
    expect(parseConcurrency("2.7")).toEqual({ max: 2, warning: null });
  });
  test("未设置 → 默认值", () => {
    expect(parseConcurrency(undefined)).toEqual({ max: 2, warning: null });
    expect(parseConcurrency(undefined, 6)).toEqual({ max: 6, warning: null });
  });
  test("非法值回退默认并告警（原实现在这些取值下任务永远排队且无任何报错）", () => {
    for (const bad of ["abc", "0", "", "  ", "-1", "NaN", "Infinity"]) {
      const r = parseConcurrency(bad, 2);
      expect(r.max).toBe(2);
      expect(r.warning).toContain("AGENT_MAX_CONCURRENT");
      expect(r.warning).toContain("2");
    }
    expect(parseConcurrency("0").warning).toContain("永远排队");
  });
});

// ===== 可挂起租约（统一决策 A 期增补·C3）=====
describe("ProviderPool：可挂起租约", () => {
  test("suspend 释放容量给等待者；再次 suspend 返回 false", async () => {
    const pool = new ProviderPool({ maxConcurrent: 1 });
    const hold = latch();
    const leaseA = pool.acquireLease("zai");
    const runA = leaseA.run(async () => hold.promise);
    await settle();
    expect(pool.snapshot()).toEqual({ slots: { used: 1, max: 1 }, waiters: 0 });
    expect(leaseA.suspend()).toBe(true);
    await settle();
    expect(pool.snapshot()).toEqual({ slots: { used: 0, max: 1 }, waiters: 0 });
    expect(leaseA.suspend()).toBe(false); // 已挂起，幂等拒绝
    hold.resolve();
    await runA;
  });

  test("挂起后等待者获得容量；resume 重新 FIFO 取槽", async () => {
    const pool = new ProviderPool({ maxConcurrent: 1 });
    const hold = latch();
    const leaseA = pool.acquireLease("zai");
    const runA = leaseA.run(async () => hold.promise);
    await settle();
    let bRan = false;
    const bHold = latch();
    const leaseB = pool.acquireLease("zai");
    const runB = leaseB.run(async () => { bRan = true; await bHold.promise; });
    await settle();
    expect(bRan).toBe(false); // B 排队
    expect(leaseA.suspend()).toBe(true);
    await settle();
    expect(bRan).toBe(true);  // 挂起后 B 获得容量
    // A resume：容量满（B 在跑）→ FIFO 排队；B 结束后 A 恢复
    let aResumed = false;
    const resumeP = leaseA.resume().then(() => { aResumed = true; });
    await settle();
    expect(aResumed).toBe(false);
    hold.resolve();
    bHold.resolve(); // 释放 B：A 的租约在暂停态已被 close（无槽），B 释放后容量归零
    await runB;
    await resumeP;
    expect(aResumed).toBe(true);
    await runA;
    expect(pool.used()).toBe(0);
  });

  test("重取等待中 close：摘除等待者，resolve 不占槽、不幽灵续跑", async () => {
    const pool = new ProviderPool({ maxConcurrent: 1 });
    const hold = latch();
    const leaseA = pool.acquireLease("zai");
    const runA = leaseA.run(async () => hold.promise);
    await settle();
    expect(leaseA.suspend()).toBe(true);
    await settle();
    let bRan = false;
    const leaseB = pool.acquireLease("zai");
    const runB = leaseB.run(async () => { bRan = true; });
    await settle();
    expect(bRan).toBe(true);
    const resumeP = leaseA.resume();
    await settle(); // A 在队列重取（B 占满）
    leaseA.close(); // 回合终止：关闭租约
    hold.resolve();
    await runB;
    await resumeP;
    expect(pool.used()).toBe(0); // A 未幽灵续跑
    expect(pool.snapshot().waiters).toBe(0);
  });

  test("close 幂等：双 close 不重复释放容量", async () => {
    const pool = new ProviderPool({ maxConcurrent: 2 });
    const lease = pool.acquireLease("zai");
    const run = lease.run(async () => 1);
    lease.close();
    lease.close();
    await run;
    expect(pool.snapshot()).toEqual({ slots: { used: 0, max: 2 }, waiters: 0 });
  });
});

// ---------- C3 生产接线（2026-12-17）：acquireSlotWithLease = withAgentSlot 的可测真身 ----------
import { acquireSlotWithLease, getAgentSlotLease } from "./provider-pool";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("acquireSlotWithLease（C3 接线：fn 执行期 ALS 注入租约）", () => {
  test("① fn 执行期 getAgentSlotLease 返回本回合租约；ask_user 挂起 suspend 让槽 → B 立即获槽；resume 重取后 A 续跑，终态 used=0", async () => {
    const pool = new ProviderPool({ maxConcurrent: 1 });
    let leaseSeen: ReturnType<typeof getAgentSlotLease> = undefined;
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => { releaseA = r; });
    let aDone = false;
    const a = acquireSlotWithLease(pool, "zai", async () => {
      leaseSeen = getAgentSlotLease(); // ① ALS 注入：ask_user 将取到它做 suspend/resume
      await gateA;                     // 模拟 ask_user 挂起等人
      aDone = true;
    });
    await sleep(30); // 让 A 取槽并进入挂起等待
    expect(leaseSeen).toBeDefined();                       // ① 注入生效
    expect(pool.snapshot().slots.used).toBe(1);
    // ask_user 挂起：suspend 让槽（真实流程在 ask-gate.ts:194）
    expect(leaseSeen!.suspend()).toBe(true);
    expect(pool.snapshot().slots.used).toBe(0);            // ② 容量已让出
    // B 会话立即获槽（旧行为：A 占槽时 B 只能排队）
    let bDone = false;
    const b = acquireSlotWithLease(pool, "zai", async () => { bDone = true; });
    await sleep(30);
    expect(bDone).toBe(true);                              // ③ B 不被 A 的挂起卡死
    await b;
    expect(pool.snapshot().slots.used).toBe(0);
    // 用户回答：resume 重取槽（ask-gate.ts:180），随后 A 续跑收尾
    await leaseSeen!.resume();
    expect(pool.snapshot().slots.used).toBe(1);            // A 重取到手
    releaseA();
    await a;
    expect(aDone).toBe(true);
    await sleep(10); // run 的 finally(closeLease) 在外层 resolve 之后的微任务执行
    expect(pool.snapshot().slots.used).toBe(0);            // 终态：无泄漏
  });

  test("② resume 排队：B 占槽不放时 A 的重取 FIFO 等待，B 释放后 A 才续跑", async () => {
    const pool = new ProviderPool({ maxConcurrent: 1 });
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => { releaseA = r; });
    let releaseB!: () => void;
    const gateB = new Promise<void>((r) => { releaseB = r; });
    const order: string[] = [];
    let leaseA!: ReturnType<typeof getAgentSlotLease>;
    const a = acquireSlotWithLease(pool, "zai", async () => {
      leaseA = getAgentSlotLease(); // ALS 仅在 fn 执行期有效——从回合内捕获
      await gateA; order.push("A-resumed");
    });
    await sleep(30);
    expect(leaseA).toBeDefined();
    leaseA!.suspend();
    // B 先占住唯一的槽不放
    const b = acquireSlotWithLease(pool, "zai", async () => {
      order.push("B-start");
      await gateB;
      order.push("B-end");
    });
    await sleep(30);
    expect(order).toEqual(["B-start"]);
    const resumed = leaseA!.resume(); // A 重取：槽被 B 占着 → FIFO 排队
    await sleep(30);
    expect(order).toEqual(["B-start"]);                    // 未抢跑
    releaseB();                                            // B 释放 → A 重取到手
    await resumed;
    expect(order).toContain("B-end");
    releaseA();
    await a;
    expect(order[order.length - 1]).toBe("A-resumed");     // A 续跑在 B 之后
    await sleep(10);
    expect(pool.snapshot().slots.used).toBe(0);
  });

  test("③ fn 同步抛错：租约仍关闭、槽位归零（不瘫痪池）", async () => {
    const pool = new ProviderPool({ maxConcurrent: 1 });
    const a = acquireSlotWithLease(pool, "zai", ((): Promise<void> => {
      throw new Error("sync boom");
    }) as unknown as () => Promise<void>);
    const r = (await a) as unknown as Error;
    expect(r.message).toBe("sync boom");                   // 失败转返回值（既有语义）
    await sleep(10);
    expect(pool.snapshot().slots.used).toBe(0);
  });
});
