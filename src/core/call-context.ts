// call-context.ts — 跨模块实例的「调用上下文」共享桥（operator + 当前工单号）。
//
// 背景（PLAN-TEAM-DEPLOY A2 遗留）：yunxiao-write 写扩展经 jiti 以独立模块实例加载，配置只能走
// env（见 core/agent.ts 的 YUNXIAO_SPACE_CONFIG 注释；运行时目录下没有 src/，扩展不能 import 内核模块）。
// 云效写操作要记 operator/工单号（与 advance/prompt 审计同口径），而 operator 在内核 ALS 里沿 await 链
// 传播（HTTP 请求 → advance → execStage → runRole → session.prompt → 工具调用，全链可取）——但 jiti
// 实例里的 AsyncLocalStorage 是另一个对象，直接读不到。因此把两个 store 挂到 globalThis：
// 内核写（runWithOperator / runRole 包装层的 runWithTicket），扩展经 globalThis.__piCallContext 读
// 同一 store——同进程跨实例共享，语义与单实例完全一致。
import { AsyncLocalStorage } from "node:async_hooks";

interface CallContextBridge { operator: AsyncLocalStorage<string>; ticket: AsyncLocalStorage<string> }

/** globalThis 挂载：模块被多实例加载（jiti / 热载）时复用同一 bridge，store 单例不漂移 */
const g = globalThis as typeof globalThis & { __piCallContext?: CallContextBridge };
const bridge: CallContextBridge = g.__piCallContext ?? {
  operator: new AsyncLocalStorage<string>(),
  ticket: new AsyncLocalStorage<string>(),
};
g.__piCallContext = bridge;

/** auth.ts 的 operator 上下文用这同一个 store（A2：云效写扩展经桥读取，身份口径不分叉） */
export const sharedOperatorStore = bridge.operator;
/** 工单号上下文 store：runRole 包装层写入（runWithTicket），工具调用链任意深处可取 */
export const sharedTicketStore = bridge.ticket;

/** 在指定工单上下文中执行 fn：期间 currentTicket() 返回它（沿 await 链传播，与 runWithOperator 同语义） */
export function runWithTicket<T>(ticketId: string, fn: () => T): T {
  return sharedTicketStore.run(ticketId || "", fn);
}

/** 当前工单号；无上下文（定时任务/独立脚本）= 空串（审计侧 object 回退到云效对象自身标识） */
export function currentTicket(): string {
  return sharedTicketStore.getStore() ?? "";
}
