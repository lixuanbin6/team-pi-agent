import { expect, test } from "bun:test";
// 防重入：advance() 入口处的 per-工单互斥（core/agent.ts 的 busyTickets）。
// 这里是对那几行守卫逻辑的摘录做行为验证——守卫本体包在 advance() 130 行的函数体里，
// 单独抽出来只为可测会改动核心函数的入参，收益不抵风险，所以保留摘录，并如实注明它不是真身。
//
// 全局并发闸（withAgentSlot）【不】在这里测：以前这里放的是一份手抄的内联拷贝，与真身早已分叉。
// 真身现在在 src/provider-pool.ts，由 src/provider-pool.test.ts 直接覆盖。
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
