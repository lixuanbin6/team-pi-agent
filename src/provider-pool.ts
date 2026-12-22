// provider-pool.ts — 按供应商划分的并发闸（信号量）
//
// 这段算法原先内联在 core/agent.ts 里。当时 src/concurrency.test.ts 测的是一份手抄的拷贝，不是它。
// 现在真身放在这个不依赖 agent.ts 的独立模块里，直接被单测覆盖；
// agent.ts 的 withAgentSlot 只是它的一层薄包装（加事件），对外签名不变。
//
// 语义（保持与抽取前逐条一致——改动其中任何一条都是行为变更，需要逐个核对调用方）：
//   * 每个 provider 一个池，容量相同，互不挤占。
//   * 有空位立即执行；否则进入 FIFO 等待队列。
//   * fn 失败时：promise 照常【落定】，但落定成 fulfilled，值是失败的 reason（then(res, res)）——
//     也就是 rejection 被转成了返回值，await 它不会 throw。这是抽取前就有的行为，这里原样保留：
//     8 个调用点里有 7 个传的是自己不 reject 的 runPromptSafe / 带 .catch 的 promise，
//     剩下 1 个（runRole 冷启动）依赖的是后续状态而不是返回值。要改成「失败就 reject」，
//     得先给那个调用点补错误处理，属于单独的改动。
//   * 槽位在 fn 落定之后释放（成功失败都一样）。
//   * 一次释放最多唤醒一个等待者——即使此刻别的 provider 也有空位。不会饿死：
//     被唤醒者落定时会再触发下一轮唤醒；队列是 FIFO，先来的先被服务。
//   * 某个 provider 的在飞数归零后，它的条目仍留在表里（值为 0）——与抽取前一致。
//   * 容量向下取整（原实现用 `< n` 比较，小数容量实际允许 ceil(n) 个并发；并发不会有人设成小数）。
//
// 相对抽取前修掉的一处缺陷：fn【同步】抛出时（不是返回 rejected promise），原实现里 .then/.finally
// 链根本没建立，槽位被占住永不释放——该供应商的池永久少一个容量，容量为 1 时直接瘫痪到重启。
// 现在 fn 同步抛出也转成 rejected promise 走同一条路径，槽位一定释放。失败仍按上面的既有语义落定。

import { AsyncLocalStorage } from "node:async_hooks";

export interface PoolWaiter {
  provider: string;
  key: string;
  run: () => void;
}

export interface ProviderPoolOptions {
  /** 每个供应商的最大并发 */
  maxConcurrent: number;
  /** 任务开始占用槽位时回调（agent.ts 用它发 queue-start 事件） */
  onStart?: (key: string) => void;
  /** 任务进入等待队列时回调，position 为 1 起的队列位置 */
  onQueue?: (key: string, position: number) => void;
}

export class ProviderPool {
  private readonly max: number;
  private readonly inFlight = new Map<string, number>();
  private waiters: PoolWaiter[] = [];
  private readonly onStart?: (key: string) => void;
  private readonly onQueue?: (key: string, position: number) => void;

  constructor(opts: ProviderPoolOptions) {
    if (!Number.isFinite(opts.maxConcurrent) || opts.maxConcurrent < 1) {
      throw new Error(`ProviderPool: maxConcurrent 必须是 >= 1 的整数，收到 ${opts.maxConcurrent}`);
    }
    this.max = Math.floor(opts.maxConcurrent);
    this.onStart = opts.onStart;
    this.onQueue = opts.onQueue;
  }

  inFlightOf(provider: string): number {
    return this.inFlight.get(provider) ?? 0;
  }

  /** 所有供应商当前在飞的任务总数 */
  used(): number {
    let used = 0;
    for (const v of this.inFlight.values()) used += v;
    return used;
  }

  get waiterCount(): number {
    return this.waiters.length;
  }

  /** 只读快照（/agents 仪表用） */
  snapshot(): { slots: { used: number; max: number }; waiters: number } {
    return { slots: { used: this.used(), max: this.max }, waiters: this.waiters.length };
  }

  acquire<T>(provider: string, fn: () => Promise<T>, key = ""): Promise<T> {
    return new Promise<T>((res) => {
      const start = () => {
        this.inFlight.set(provider, this.inFlightOf(provider) + 1);
        // fn 同步抛出时 .then/.finally 不会挂上 → 槽位永不释放。所以先把「调用 fn」包成一定存在的 promise。
        const call = (): Promise<T> => {
          try {
            if (key && this.onStart) this.onStart(key);
            return fn();
          } catch (e) {
            return Promise.reject(e);
          }
        };
        // then(res, res)：失败也让外层落定（值 = 失败 reason，见文件头的语义说明）。finally 释放槽位并唤醒下一个。
        call().then(res, res).finally(() => this.release(provider));
      };
      if (this.inFlightOf(provider) < this.max) start();
      else {
        this.waiters.push({ provider, key, run: start });
        if (key && this.onQueue) this.onQueue(key, this.waiters.length);
      }
    });
  }

  private release(provider: string): void {
    this.inFlight.set(provider, this.inFlightOf(provider) - 1);
    this.wakeNext();
  }

  private wakeNext(): void {
    // 只唤醒一个：挑第一个「所属供应商此刻有空位」的等待者（可能不是队首——队首的池可能还满着）
    const next = this.waiters.findIndex((w) => this.inFlightOf(w.provider) < this.max);
    if (next >= 0) this.waiters.splice(next, 1)[0].run();
  }

  // ===== 可挂起租约（统一决策 A 期增补·C3）：ask_user 挂起期间释放槽位给其他会话，
  // 回答后重新取槽继续。租约独占释放权（回合 finally 调 close），杜绝二次减计数。=====
  private readonly leases = new Map<number, LeaseInternal>();
  private leaseSeq = 0;

  /** 申请租约：返回后立即尝试取槽（有容量即 held，否则 FIFO 入队）。用 run() 在槽内执行回合。 */
  acquireLease(provider: string, key = ""): SlotLease {
    const pool = this; // 对象字面量方法内的 this 是 handle——池操作一律经 pool 引用
    const lease: LeaseInternal = { id: ++this.leaseSeq, provider, key, state: "queued" };
    this.leases.set(lease.id, lease);
    const tryStartOrEnqueue = () => {
      if (lease.state !== "queued" && lease.state !== "reacquiring") return;
      console.log("[dbg tryStart]", JSON.stringify({ state: lease.state, inFlightOf: this.inFlightOf(provider), max: this.max, maxType: typeof this.max, provider, hasResolve: Boolean(lease.startedResolve) }));
      if (this.inFlightOf(provider) < this.max) {
        console.log("[dbg tryStart] → 取槽成功，置 held");
        this.inFlight.set(provider, this.inFlightOf(provider) + 1);
        lease.state = "held";
        try { if (lease.key && this.onStart) this.onStart(lease.key); } catch (e) { console.error("[dbg onStart 抛错]", (e as Error).message); }
        try { lease.startedResolve?.(); } catch (e) { console.error("[dbg startedResolve 抛错]", (e as Error).message); }
        lease.reacquireResolve?.(); // C3：resume 在槽位重取到手时 resolve（无槽则保持挂起至容量）
        console.log("[dbg tryStart] held 完整走完");
      } else {
        const waiter: PoolWaiter = { provider, key: lease.key, run: () => tryStartOrEnqueue() };
        lease.waiter = waiter;
        this.waiters.push(waiter);
        if (lease.key && this.onQueue) this.onQueue(lease.key, this.waiters.length);
      }
    };
    const handle: SlotLease = {
      id: lease.id,
      provider,
      run<T>(fn: () => Promise<T>): Promise<T> {
        return new Promise<T>((res) => {
          lease.startedResolve = () => {
            const call = (): Promise<T> => {
              try { return fn(); } catch (e) { return Promise.reject(e); }
            };
            call().then(res, res).finally(() => pool.closeLease(lease.id));
          };
          tryStartOrEnqueue();
        });
      },
      suspend(): boolean {
        const l = pool.leases.get(lease.id)!;
        if (l.state !== "held") return false;
        pool.inFlight.set(provider, pool.inFlightOf(provider) - 1);
        l.state = "suspended";
        pool.wakeNext(); // 容量让给等待者
        return true;
      },
      resume(): Promise<void> {
        const l = pool.leases.get(lease.id)!;
        if (l.state !== "suspended") return Promise.resolve();
        l.state = "reacquiring";
        return new Promise<void>((res) => {
          l.reacquireResolve = res;
          tryStartOrEnqueue();
        });
      },
      close(): void { pool.closeLease(lease.id); },
    };
    return handle;
  }

  private closeLease(id: number): void {
    const l = this.leases.get(id);
    if (!l || l.state === "closed") return;
    if (l.state === "held") {
      this.inFlight.set(l.provider, this.inFlightOf(l.provider) - 1);
      this.wakeNext();
    } else if (l.waiter) {
      const i = this.waiters.indexOf(l.waiter);
      if (i >= 0) this.waiters.splice(i, 1);
      l.startedResolve?.(); l.reacquireResolve?.(); // 关闭即放弃排队：resolve 挂起的 run/reacquire（无槽）
    }
    // suspended/reacquiring 关闭：无占用可还（挂起时已还容量/重取尚未到手）
    l.state = "closed";
    this.leases.delete(id);
  }
}

export interface SlotLease {
  readonly id: number;
  readonly provider: string;
  /** 槽位到手（held）后解析；挂起/重取期间挂起 */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** 挂起：释放槽位（容量让给等待者）。仅 held 态可挂起；返回是否真的挂起 */
  suspend(): boolean;
  /** 恢复：重新取槽（必要时 FIFO 入队），resolve 于槽位重新到手 */
  resume(): Promise<void>;
  /** 关闭租约（回合结束释放槽位）。幂等 */
  close(): void;
}

interface LeaseInternal {
  id: number;
  provider: string;
  key: string;
  state: "queued" | "held" | "suspended" | "reacquiring" | "closed";
  waiter?: PoolWaiter;
  startedResolve?: () => void;
  reacquireResolve?: () => void;
}

// ALS 传播：ask_user 工具经 getAgentSlotLease 取当前回合租约（挂起/恢复），不依赖 key
const agentSlotStorage = new AsyncLocalStorage<SlotLease>();
export function runWithSlotLease<T>(lease: SlotLease | undefined, fn: () => T): T {
  return lease ? agentSlotStorage.run(lease, fn) : fn();
}
export function getAgentSlotLease(): SlotLease | undefined {
  return agentSlotStorage.getStore();
}

// ===== C3 生产接线（2026-12-17）：回合入口统一走租约路径 =====
// 此前 agent.ts 的 withAgentSlot 直连 pool.acquire——租约机制存在但从未被生产调用，
// ALS 里永远没有租约，ask_user 挂起时的 suspend/resume 是空操作（并发会话时 A 挂起
// 等人白占槽，B 被排队卡死）。现在 fn 执行期注入租约：ask-gate 挂起让槽、回答重取，
// fn 落定/抛出由 run 的 finally 关闭租约（同步抛错也释放，见 closeLease 兜底）。
// 失败转返回值的既有语义不变（lease.run 内 then(res, res) 同款）。
export function acquireSlotWithLease<T>(
  pool: ProviderPool, provider: string, fn: () => Promise<T>, key = "",
): Promise<T> {
  const lease = pool.acquireLease(provider, key);
  return lease.run(() => runWithSlotLease(lease, fn));
}

/**
 * 解析并发容量（AGENT_MAX_CONCURRENT）。
 *
 * 为什么不直接 Number(env)：设成 abc / 0 / 空串 / -1 时，原实现里「有空位」的判断恒为 false——
 * 内核照常启动、不报任何错，但所有模型任务永远排在队列里（实测）。空串尤其容易出现在 launchd plist 里。
 * 这里对非法值回退到默认并打一行错误日志，让配置错误在启动时就可见。
 */
export function parseConcurrency(raw: string | undefined, fallback = 2): { max: number; warning: string | null } {
  const invalid = (why: string): { max: number; warning: string | null } => ({
    max: fallback,
    warning: `AGENT_MAX_CONCURRENT=${JSON.stringify(raw ?? null)} ${why}，已回退到 ${fallback}`,
  });
  if (raw === undefined) return { max: fallback, warning: null };
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) return invalid("不是数字");
  if (n < 1) return invalid("小于 1（会导致所有任务永远排队）");
  return { max: Math.floor(n), warning: null };
}
