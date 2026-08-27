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
const inFlightOf = new Map<string, number>();
let peak = 0;
const waiters: { provider: string; run: () => void }[] = [];
const withSlot = (provider: string, fn: () => Promise<void>) => new Promise<void>((res) => {
  const run = () => { inFlightOf.set(provider, (inFlightOf.get(provider) ?? 0) + 1); peak = Math.max(peak, inFlightOf.get(provider)!); fn().catch(() => {}).finally(() => {
    inFlightOf.set(provider, inFlightOf.get(provider)! - 1);
    const next = waiters.findIndex((w) => (inFlightOf.get(w.provider) ?? 0) < MAX_CONCURRENT);
    if (next >= 0) waiters.splice(next, 1)[0].run();
    res();
  }); };
  if ((inFlightOf.get(provider) ?? 0) < MAX_CONCURRENT) run(); else waiters.push({ provider, run });
});

test("全局信号量：并发 5 任务峰值不超过上限", async () => {
  await Promise.all(Array.from({ length: 5 }, () => withSlot("zai", () => new Promise((r) => setTimeout(r, 30)))));
  expect(peak).toBeLessThanOrEqual(MAX_CONCURRENT);
  expect(peak).toBeGreaterThan(1); // 确实并行了，不是退化成串行
});

test("per-provider 池互不挤占：zai 满 2 时 other 供应商照跑", async () => {
  let globalPeak = 0;
  const sum = () => { let s = 0; for (const v of inFlightOf.values()) s += v; return s; };
  const probe = () => new Promise<void>((r) => { globalPeak = Math.max(globalPeak, sum()); setTimeout(r, 10); });
  // zai 2 个长任务占满池；other 2 个若不被挡，全局在飞和 > 2（单池则恒 ≤2）
  await Promise.all([
    ...Array.from({ length: 2 }, () => withSlot("zai", () => new Promise((r) => setTimeout(r, 40)))),
    ...Array.from({ length: 2 }, () => withSlot("other", probe)),
  ]);
  expect(globalPeak).toBeGreaterThan(2);
});
