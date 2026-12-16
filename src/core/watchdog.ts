// watchdog.ts — 子代理看门狗（借鉴 Wa-PiAgent：所有事件都算进展）（自 core/agent.ts 拆出，PLAN-v12 E 组工程收尾）
// 每会话记录最后进展时间与是否在工具执行中；setInterval 探活，无进展超档 → abort + error/done 终态帧
// 档位：工具执行中 20 分钟（mvn 全量编译等长命令）/ 非工具 2 分钟（LLM 流式卡死）
// 依赖注入：会话表/错误表/emit 经 createWatchdog 显式传入——本模块不 import agent.ts（防成环），单测可用假会话表直测强杀路径。
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { pauseAsksOf } from "./ask-gate";

// 看门狗预算。默认：工具执行中 20 分钟 / 其余 2 分钟，每 30 秒巡检一次。
// 环境变量只为测试缩短时间线而存在（集成测试里跑不了一轮 2 分钟）；生产不设置。
const envMs = (name: string, dflt: number) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : dflt; };
// 预算文案：按实际大小选单位（测试里预算可能是几百毫秒，此前写死「分钟」会显示成「0 分钟」）
const fmtBudget = (ms: number) => ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(ms % 1000 ? 1 : 0)} 秒` : `${Math.round(ms / 60_000)} 分钟`;

export interface WatchdogDeps {
  sessions: Map<string, AgentSession>;
  lastErrorOf: Map<string, string>;
  emit: (event: object) => void;
  // 预算覆盖（单测缩短时间线用）；不传则读 TEAM_PI_WATCH_* 环境变量并回退默认档
  budgets?: { toolMs?: number; idleMs?: number; tickMs?: number };
}

export function createWatchdog(deps: WatchdogDeps) {
  const WATCH_TOOL_MS = deps.budgets?.toolMs ?? envMs("TEAM_PI_WATCH_TOOL_MS", 20 * 60_000);
  const WATCH_IDLE_MS = deps.budgets?.idleMs ?? envMs("TEAM_PI_WATCH_IDLE_MS", 2 * 60_000);
  const WATCH_TICK_MS = deps.budgets?.tickMs ?? envMs("TEAM_PI_WATCH_TICK_MS", 30_000);
  const { sessions, lastErrorOf, emit } = deps;
  const watchMap = new Map<string, { last: number; inTool: boolean; timer: ReturnType<typeof setInterval>; accum: number; waitingHuman?: boolean }>();
  // pi 1.8 破坏面适配：agent_settled 自带 {aborted}。但 agent_end 先于 agent_settled 到达且无 aborted 指示——
  // 本地 abort 入口先标记（看门狗强杀/主动停止/工单重启），收尾处理器据标记+1.8 字段判定中断收尾
  const abortedKeys = new Set<string>();

  function watchStart(key: string): void {
    watchStop(key);
    watchMap.set(key, { last: Date.now(), inTool: false, accum: 0, timer: setInterval(() => {
      const w = watchMap.get(key);
      if (!w) return;
      // C2：等待人工输入（ask_user 挂起）不是僵死——刷新水位并跳过预算判死
      if (w.waitingHuman) { w.last = Date.now(); return; }
      const budget = w.inTool ? WATCH_TOOL_MS : WATCH_IDLE_MS;
      if (Date.now() - w.last < budget) return;
      const sess = sessions.get(key);
      watchStop(key);
      const msg = `看门狗：${fmtBudget(budget)}无任何进展事件，判定僵死，已中断本会话`;
      lastErrorOf.set(key, msg);
      markAborted(key); // 中断收尾：收尾处理器不当作正常完成（不报 turn/不全勾计划卡）
      // 批 1（C1）：强杀同样清理挂起提问（取消语义）——否则删定时器后挂起永不释放
      pauseAsksOf(key, "[看门狗判死] 会话强制中断，挂起提问取消");
      emit({ key, type: "error", message: msg });
      emit({ key, type: "done" });
      try { sess?.abort(); } catch {}
      try { sess?.dispose(); } catch {}
      sessions.delete(key);
    }, WATCH_TICK_MS) });
  }
  function watchTouch(key: string, inTool?: boolean): void {
    const w = watchMap.get(key);
    if (!w) return;
    w.last = Date.now();
    if (inTool !== undefined) w.inTool = inTool;
  }
  // C2：等待人工输入进入/退出（ask_user 挂起期间跳过无进展判死；退出时刷新水位恢复预算）
  function watchWaitEnter(key: string): void {
    const w = watchMap.get(key);
    if (!w) return;
    w.waitingHuman = true;
    w.last = Date.now();
  }
  function watchWaitExit(key: string): void {
    const w = watchMap.get(key);
    if (!w) return;
    w.waitingHuman = false;
    w.last = Date.now();
  }
  function watchStop(key: string): void {
    const w = watchMap.get(key);
    if (w) { clearInterval(w.timer); watchMap.delete(key); }
  }
  // v12: 看门狗每轮重武装——watchStart 只在新建会话时跑（runRole 内），复用会话第 2+ 轮无人看守：
  // 模型流静默断掉（无 error/agent_end，prompt Promise 永不落定）→ 永无终态帧，UI 转圈、槽位看着正常但会话僵尸（12-03 HLKCRM-4381 第二轮实测）。
  // 每轮获槽后调 watchArm：已有表则重置计时，没有则补 watchStart——静默断流 2min 无进展被 abort + error/done 终态帧兜底。
  function watchArm(key: string): void {
    const w = watchMap.get(key);
    if (w) { w.last = Date.now(); w.inTool = false; w.accum = 0; return; }
    watchStart(key);
  }
  function markAborted(key: string): void { abortedKeys.add(key); }
  // 收尾处理器（agent.ts runRole subscribe）读/清本地中断标记用；watchGet 供 turn 工时累计读 accum
  const watchGet = (key: string) => watchMap.get(key);
  const isAborted = (key: string) => abortedKeys.has(key);
  const clearAborted = (key: string) => { abortedKeys.delete(key); };

  return { watchStart, watchTouch, watchStop, watchWaitEnter, watchWaitExit, watchArm, watchGet, markAborted, isAborted, clearAborted };
}
export type Watchdog = ReturnType<typeof createWatchdog>;
