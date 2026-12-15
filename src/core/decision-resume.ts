// decision-resume.ts — 暂停恢复与重启扫描（统一决策阶段一·任务 5）
//
// 规格锚点："原等待结束后……暂停当前步骤并释放运行资源"；"恢复由唯一领取者按原任务、
// 原角色和步骤处理"；"重启不重发；普通回答不可重放写操作"；"重启扫描未完成记录，
// 缺上下文、依赖或版本不符时暂停，提示人工接手"。
//
// 职责边界：本模块只做"暂停标记 + 领取核验 + 重启扫描"，不含任何执行指令——
// claimResume 返回体仅已保存回答与逐项进度，继续执行的决策在调用方（普通回答
// 不可重放写操作：调用方拿到 answers 后自行走授权/执行链路，本模块不代执行）。
//
// 全局约束：本模块无任何模块级内存状态——重启等价语义：进程重启后重新调用即
// 等价重启，状态全部落在 DECISION_DIR() 的记录文件里；所有写入经 decision-store
// 的 setResumeFlag（tmp+rename 原子替换）；不新增 npm 依赖。
//
// 领取顺序（claimResume）："先持久领取"——setResumeFlag "claimed" 成功后才返回
// 成功体，两阶段之间崩溃/并发的第二次领取会在下次读到 claimed 被拒，保证唯一领取者。
// 核验顺序：not-found → cancelled（补充裁决：已取消记录终态优先，不得领取继续）
// → manual（已转人工不可自动领取）→ claim（已有唯一领取者）
// → mismatch（origin 三元组逐项比对）→ account（record.accountId ≠ accountId；
// 删号重建必得新编号，旧编号与新号不等即拦截，绝不续用旧批准）→ expired
// （期限逐次按 serviceNow() 核对）→ 持久领取。
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DECISION_DIR } from "./paths";
import {
  loadDecisionRecord,
  setResumeFlag,
  serviceNow,
  type DecisionRecord,
  type DecisionItemStatus,
} from "./decision-store";
import { pauseAsksOf } from "./ask-gate";

// ---------- 暂停：释放原等待并落盘恢复标记 ----------
// pauseAsksOf 使该会话所有 pending ask 的 timer 清掉、等待 Promise 以暂停提示落定
// （agent 停止等待、当前步骤暂停、运行资源释放）；再持久化 resumeFlag="paused"，
// 恢复路径凭此标记找到未完成记录。记录缺失时 setResumeFlag 幂等返回 false，不抛错。
export function pauseForDecision(sessionKey: string, recordId: string): void {
  pauseAsksOf(
    sessionKey,
    `[决策暂停 ${recordId}] 等待已中止，本步骤已暂停并释放运行资源。不要继续假设或执行任何写操作；恢复由唯一领取者按原任务/原角色/原步骤继续。`,
  );
  setResumeFlag(recordId, "paused");
}

// ---------- 恢复：唯一领取者核验后先持久领取 ----------
// 返回体仅已保存回答与逐项进度（items 剥掉 payload——那是执行指令，不是进度），
// 不含任何授权或执行指令；继续执行的决策在调用方。
export interface ResumeItemProgress {
  itemId: string;
  kind: string;
  title: string;
  status: DecisionItemStatus;
  externalRef?: string;
}
export type ClaimResumeResult =
  | { ok: true; answers: DecisionRecord["answers"]; items: ResumeItemProgress[] }
  | { ok: false; reason: "claim" | "mismatch" | "manual" | "account" | "expired" | "not-found" | "cancelled" };

export function claimResume(
  recordId: string,
  origin: DecisionRecord["origin"],
  accountId: string,
): ClaimResumeResult {
  const record = loadDecisionRecord(recordId);
  if (!record) return { ok: false, reason: "not-found" };
  // 已取消（补充裁决，接口扩展）："取消不继续"覆盖恢复路径——终态优先于 manual/claim，
  // 已取消记录不得被领取继续（cancelDecision 后 resumeFlag 已置 none，若无此拦截
  // 领取核验会照常通过）
  if (record.cancelled) return { ok: false, reason: "cancelled" };
  if (record.resumeFlag === "manual") return { ok: false, reason: "manual" };
  if (record.resumeFlag === "claimed") return { ok: false, reason: "claim" };
  const o = record.origin;
  if (o.task !== origin.task || o.session !== origin.session || o.step !== origin.step) {
    return { ok: false, reason: "mismatch" };
  }
  if (record.accountId !== accountId) return { ok: false, reason: "account" };
  // 期限逐次按服务时间核对（晚于 deadlineAt 才过期，恰好到期仍可领取）
  if (serviceNow() > record.deadlineAt) return { ok: false, reason: "expired" };
  // 先持久领取：标记落盘成功才返回成功体（先持久领取，后交付进度）
  if (!setResumeFlag(recordId, "claimed")) return { ok: false, reason: "not-found" };
  return {
    ok: true,
    answers: record.answers,
    items: record.items.map(({ payload: _payload, ...progress }) => progress),
  };
}

// ---------- 重启扫描：遍历 records/ 只做读取与 setResumeFlag ----------
// "重启不重发"：扫描只标记，零执行调用——恢复后的执行由领取者走正常链路。
// 版本不符 → 列入 manual 且不发生任何写操作调用（schema 不兼容的记录不可安全
// 读改写，只报告提示人工接手）；已有唯一领取者（claimed）不动，计入 claimedCount
// 观测（阶段二任务 1）；已转人工（manual）重复提示但不重复写；已有回答（answers）
// 不属于"待决策"，不重标也不重发，其中"已答未签发"（无 approval）收入 answered
// 可观测（阶段二任务 1）；有 approval 且存在 claimed item（阶段三终审修复(a)：执行中
// 崩溃残留）置 manual 转人工，绝不自动重发；已取消（cancelled，阶段二任务 1）为终止态：先于版本核对
// 跳过——不复活为 paused、不计数、不报告（cancel 已置 resumeFlag none，扫描若不跳过
// 会把已取消记录重新拉回恢复管线，违背"取消不继续"）。
// 半截 JSON → loadDecisionRecord 返回 null，跳过（宁空勿崩，人工可见于文件）。
export interface ScanResult {
  paused: string[]; // 本轮置为 paused 的未完成记录（可被 claimResume 领取）
  manual: string[]; // 需人工接手：planVersion 不符，执行中崩溃残留（claimed item，终审修复(a)），或此前已标记 manual
  answered: string[]; // 已答未签发（有 answers 无 approval）：等待执行侧处理，可观测
  claimedCount: number; // 已被唯一领取者领取（claimed）的记录数：恢复在途，可观测
}

export function scanUnfinished(planVersion?: number): ScanResult {
  const out: ScanResult = { paused: [], manual: [], answered: [], claimedCount: 0 };
  let names: string[];
  try {
    names = readdirSync(join(DECISION_DIR(), "records"));
  } catch {
    return out; // records/ 目录尚不存在 → 无记录可扫
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue; // 跳过 tmp 中间文件（.tmp-* 不以 .json 结尾）
    const record = loadDecisionRecord(name.replace(/\.json$/, ""));
    if (!record) continue;
    if (record.cancelled) continue; // 已取消（阶段二）：终止态，退出恢复管线，不复活不计数不报告
    if (planVersion !== undefined && record.planVersion !== planVersion) {
      out.manual.push(record.id); // 版本不符 → 只报告，不发生任何写操作调用
      continue;
    }
    // 阶段三终审修复(a)：批准后执行中的崩溃残留（claimed item = 领取落盘后、结果落盘前崩溃）
    // → 转人工。此前这类记录落进 answers 分支静默 continue，item 停 claimed：run 恒 409、
    // 执行器恒 busy，唯一出路手工改 JSON——规格「超时、重启或写入结果保存失败时先查远端，
    // 不能唯一对应就转待核实」在重启路径上连机会都没有。置 manual 后由人工核实远端三态
    // 处置（done+ref / verify / 显式重批重置 pending），见 docs/DECISION-DEPLOY.md §5。
    if (record.approval && record.items.some((x) => x.status === "claimed")) {
      if (record.resumeFlag !== "manual") setResumeFlag(record.id, "manual"); // 已转人工不重复写
      out.manual.push(record.id);
      continue;
    }
    if (record.resumeFlag === "claimed") {
      out.claimedCount += 1; // 已有唯一领取者，不动；计入恢复在途观测
      continue;
    }
    if (record.resumeFlag === "manual") {
      out.manual.push(record.id); // 已转人工：重启后继续提示人工接手，不重复写
      continue;
    }
    if (record.answers) {
      // 已有回答：等待执行侧处理，非"待决策"，不重标也不重发；
      // 其中未签发（无 approval）的计入 answered 可观测（阶段二任务 1）
      if (!record.approval) out.answered.push(record.id);
      continue;
    }
    if (setResumeFlag(record.id, "paused")) out.paused.push(record.id);
  }
  return out;
}
