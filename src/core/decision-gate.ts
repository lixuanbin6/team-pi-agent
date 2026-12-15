// decision-gate.ts — kernel 决策写闸（统一决策阶段二·任务 3）
//
// 规格锚点："每工作区仅一个决策写入服务；未取得锁、共享网络盘或多机部署不启用"；
// 阶段一遗留必带项④："decision-store 写路径加写后回读锁 token 自检"——统一由
// guardedWrite 承担（assertWriter → fn → 回读 token；锁丢失重取一次再试）。
//
// 接口（不得改名）：
//   initDecisionGate(workspace): {ok:true}|{ok:false;reason:"multi-host"|"held"}
//   gateReady(): boolean
//   guardedWrite<T>(fn: () => T): T
//   currentWorkspaceName(): string
//
// 全局约束豁免声明：本模块持有 { workspace, token }（运行时身份，非决策数据），
// 是“决策模块无内存状态”约束的唯一例外；除此之外无任何决策数据内存态。
// 契约声明（阶段三必读）：guardedWrite 锁丢失重取后会重跑一次 fn——传入的 fn 必须幂等
// 或自带去重；非幂等 fn（如外部系统写入）入闸前必须先解决双执行风险。
// 部署语义：kernel 自身就是“每工作区一个决策写入服务”的那个服务——启动即领取并
// 全程持有；重启后旧锁因 pid 已死被视为遗留锁可领取（decision-lock 判定）。
// 运行时切工作区（admin 路径 setCurrentWorkspace）不更新锁名：跨服务互斥仍由旧工作区锁
// + store 写后回读校验兑底；“切换即重 initDecisionGate”归阶段四跨端任务（阶段二账本必带）。
import { acquireDecisionLock, assertWriter } from "./decision-lock";

let held: { workspace: string; token: string } | null = null;

/** 仅供测试复位模块内 token 状态（test-only，生产禁止调用） */
export function __resetDecisionGateForTest(): void {
  held = null;
}

export function initDecisionGate(workspace: string): { ok: true } | { ok: false; reason: "multi-host" | "held" } {
  const res = acquireDecisionLock(workspace);
  if (!res.ok) return { ok: false, reason: res.reason };
  held = { workspace, token: res.token };
  return { ok: true };
}

export function gateReady(): boolean {
  return held !== null;
}

export function currentWorkspaceName(): string {
  return held?.workspace ?? "";
}

export function guardedWrite<T>(fn: () => T): T {
  if (!held) throw new Error("decision-gate: 未取得工作区决策锁（gate 未初始化），拒绝写入");
  const ws = held.workspace;
  const once = (): T => {
    assertWriter(ws, held!.token);
    const out = fn();
    assertWriter(ws, held!.token); // 写后回读 token 自检（阶段一必带项④：收窄写后锁丢失被静默覆盖的窗口）
    return out;
  };
  try {
    return once();
  } catch (err) {
    // 回读/前置断言失败（锁丢失）→ 重取一次再试；fn 自身异常（锁完好）不重试（防重复副作用），原样抛出。
    let lockLost = false;
    try {
      assertWriter(ws, held!.token);
    } catch {
      lockLost = true;
    }
    if (!lockLost) throw err;
    const res = acquireDecisionLock(ws);
    if (!res.ok) throw err; // 领不回（held/multi-host）→ 原错误为准
    held = { workspace: ws, token: res.token };
    return once();
  }
}
