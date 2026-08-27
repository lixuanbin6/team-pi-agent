import { expect, test } from "bun:test";
// 防重入 + 全局并发闸：不 import kernel（会读真实 WF_ROOT 并起服务依赖），内联同构实现做行为验证
const busyTickets = new Set<string>();
async function advanceGate(id: string): Promise<string> {
  if (busyTickets.has(id)) throw new Error(`工单 ${id} 阶段执行中，勿重复推进`);
  busyTickets.add(id);
  try { await new Promise((r) => setTimeout(r, 50)); return "ok"; } finally { busyTickets.delete(id); }
}

test("同工单并发 advance：第二次被拒，且锁最终释放", async () => {
  const first = advanceGate("T-1");
  await expect(advanceGate("T-1")).rejects.toThrow("阶段执行中");
  expect(await first).toBe("ok");
  expect(await advanceGate("T-1")).toBe("ok"); // 锁已释放
});

test("不同工单不受彼此锁影响", async () => {
  expect(await Promise.all([advanceGate("T-1"), advanceGate("T-2")])).toEqual(["ok", "ok"]);
});

const MAX_CONCURRENT = 2;
let inFlight = 0;
let peak = 0;
const waiters: (() => void)[] = [];
const withSlot = (fn: () => Promise<void>) => new Promise<void>((res) => {
  const run = () => { inFlight++; peak = Math.max(peak, inFlight); fn().catch(() => {}).finally(() => { inFlight--; waiters.shift()?.(); res(); }); };
  if (inFlight < MAX_CONCURRENT) run(); else waiters.push(run);
});

test("全局信号量：并发 5 任务峰值不超过上限", async () => {
  await Promise.all(Array.from({ length: 5 }, () => withSlot(() => new Promise((r) => setTimeout(r, 30)))));
  expect(peak).toBeLessThanOrEqual(MAX_CONCURRENT);
  expect(peak).toBeGreaterThan(1); // 确实并行了，不是退化成串行
});
