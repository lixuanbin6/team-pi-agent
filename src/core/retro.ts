// retro.ts — 迭代复盘登记（v7-F8：同 sprint 全部 deployed → 写一次性复盘任务并立即跑）（自 core/agent.ts 拆出，PLAN-v12 E 组工程收尾）
// state.retros 防重；先建任务再标记（顺序见下）。unattended 集成测试覆盖该链路。
import { loadSched, saveSched } from "./scheduler";
import { saveState, type Ticket } from "./tickets";

function firstCompletedSprint(s: { tickets: Record<string, Ticket> }): string | null {
  const map: Record<string, { total: number; done: number }> = {};
  for (const t of Object.values(s.tickets)) {
    if (!t.sprint || t.archived || t.id.startsWith("sched:") || t.id === "__global__" || t.id.startsWith("wecom:")) continue;
    const e = map[t.sprint] ??= { total: 0, done: 0 };
    e.total++;
    if (t.stage === "deployed") e.done++;
  }
  for (const [sp, e] of Object.entries(map)) if (e.total > 0 && e.done === e.total) return sp;
  return null;
}
export function maybeRetro(s: { tickets: Record<string, Ticket>; retros?: Record<string, string> }): string | null {
  const sp = firstCompletedSprint(s);
  if (!sp) return null;
  s.retros ??= {};
  if (s.retros[sp]) return null;
  // 先建任务、再标记完成。顺序反过来的话：任务建成后被删/没建成，「已复盘」标记却已经落下，
  // 复盘永远不会再来一次（生产 state.json 里 SPRINT-V62 / v38 就是这个形态：标记了，任务没了）。
  try {
    const tasks = loadSched();
    const name = `retro:${sp}`;
    tasks[name] = {
      name,
      cron: "* * * * *", // once 任务不看 cron；留合法值避免旧解析器报错
      role: "analyst",
      prompt: `迭代 ${sp} 已全部 deployed。请基于看板工单产物做一次迭代复盘：做了什么、卡在哪、下一迭代建议。不写代码，不推进工单。`,
      enabled: true,
      once: true, // 一次性：下一轮巡检即跑，跑完自动停。此前写 "0 0 1 1 *" 实际只在每年 1 月 1 日命中
    };
    saveSched(tasks);
    s.retros[sp] = new Date().toISOString();
    saveState(s as any);
    console.log(`[retro] 迭代 ${sp} 已全部 deployed，复盘任务 ${name} 已登记（once）`);
  } catch (e) { console.error(`[retro] 登记复盘任务失败（不标记完成，下次重试）:`, (e as Error).message); }
  return sp;
}
