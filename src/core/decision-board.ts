// decision-board.ts — 十态推导与决策列表查询（统一决策阶段二·任务 2）
//
// 规格锚点：十种状态可辨；十态固定顺序（优先级从高到低，命中即返回）：
// 撤销 → 失败 → 待核实 → 完成 → 失效 → 执行中 → 部分完成 → 已批准未执行 → 已答 → 待答。
// 本模块是前端十态展示的唯一真相源（T6 UI 直接消费），前端不做第二份状态逻辑。
//
// 全局约束：本模块无任何模块级内存状态——deriveDecisionState 为纯函数（无 IO，
// now 由调用方注入）；list 系列每次调用即读 DECISION_DIR()/records/，半截 JSON 经
// loadDecisionRecord 返回 null 跳过不抛错（与 decision-store"宁空勿崩"同哲学）；
// 不新增 npm 依赖。
//
// 判定语义对齐说明（语义不明确处按既有落地实现并注释）：
// - 撤销最高优先：cancelled 压过一切（含 items 全 done）——与 checkActionAllowed
//   第 0 条"批准残留也不放行"一致，已成功项不回退但状态归撤销。
// - "终态"= status ∈ {done, skipped}（与 grant-consumed"完成即失效"的终态集合一致；
//   failed/verify/claimed 在到达失效判定前已被更高优先态拦截，故失效/部分完成处的
//   "未全终态"在批准项上等价于"存在非 done/skipped 的批准项"）。
// - 批准域判定一律以 approval.itemIds 对应 items 为准（非记录全集），与
//   checkActionAllowed 的 grant-consumed 按批准清单判定同口径；清单引用记录中不存在的
//   itemId 按"非终态"处理（fail-closed，同 checkActionAllowed）。
// - 过期判定严格 >：now > deadlineAt / now > approval.expiresAt 才算过期，恰好到期
//   仍不算（与 submitAnswers"恰好到期仍可提交"、checkActionAllowed 到期语义一致）。
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DECISION_DIR } from "./paths";
import { loadDecisionRecord, serviceNow, type DecisionRecord, type DecisionItem } from "./decision-store";

// ---------- 十态（接口节已定，不得改名）----------
export type DecisionState = "cancelled" | "failed" | "verify" | "done" | "expired"
  | "executing" | "partial" | "approved" | "answered" | "pending";

export const STATE_LABEL: Record<DecisionState, string> = {
  cancelled: "撤销",
  failed: "失败",
  verify: "待核实",
  done: "完成",
  expired: "失效",
  executing: "执行中",
  partial: "部分完成",
  approved: "已批准未执行",
  answered: "已答",
  pending: "待答",
};

// ---------- 十态推导：纯函数，无 IO，now 由调用方注入 ----------
export function deriveDecisionState(record: DecisionRecord, now: number): DecisionState {
  // 形状规整（修复循环第 1 轮·裁定①）：宽松读路径会加载形状损坏但合法的 JSON
  // （items:null / 缺键、approval.itemIds 非数组），直接 .some/.map 会抛 TypeError
  // 击穿 listDecisions 的损坏文件免疫。入口一次性规整：损坏 items/itemIds 视同空清单
  // （question 记录形态，未答→待答、已答→已答），后续判定只用规整后的局部变量。
  const items: DecisionItem[] = Array.isArray(record.items) ? record.items : [];
  // 修复循环第 1 轮·裁定③：deadlineAt 规整口径与 sortByDeadline 统一（typeof number +
  // isFinite）——非法值（如 null，`now > null` 会误判失效）不参与过期判定，视同无期限，
  // 消除“参与过期却不参与排序”的错位
  const hasValidDeadline = typeof record.deadlineAt === "number" && Number.isFinite(record.deadlineAt);
  // 1. 撤销：cancelled 存在即命中，压过一切（含完成）——取消即终止，盘上批准/答案
  //    保留仅供审计，不改变状态归属
  if (record.cancelled) return "cancelled";
  // 2. 失败：任一 item failed
  if (items.some((x) => x.status === "failed")) return "failed";
  // 3. 待核实：任一 item verify，或恢复标记 manual（重启扫描判定需人工接手）
  if (items.some((x) => x.status === "verify") || record.resumeFlag === "manual") return "verify";
  // 4. 完成：items 非空且全部 ∈{done, skipped}（空 items 的 question 记录不算完成）
  if (items.length > 0 && items.every((x) => x.status === "done" || x.status === "skipped")) {
    return "done";
  }
  // 批准域快照：approval.itemIds 规整后映射到实际 items；清单引用不存在的 itemId →
  // undefined → 非终态（fail-closed，与 checkActionAllowed 同口径）；itemIds 非数组时
  // 规整为空清单（裁定①），与“畸形空清单恒落待答”同一条路径
  const approvedItems: Array<DecisionItem | undefined> = record.approval && Array.isArray(record.approval.itemIds)
    ? record.approval.itemIds.map((itemId) => items.find((x) => x.itemId === itemId))
    : [];
  const isTerminal = (x: DecisionItem | undefined): boolean => !!x && (x.status === "done" || x.status === "skipped");
  const allApprovedTerminal = approvedItems.every(isTerminal);
  // 5. 失效：①now>deadlineAt 且无 answers（期限耗尽无人答；deadlineAt 非法/缺失时
  //    视同无期限不因此过期——裁定③口径统一）；②approval 存在、now>approval.expiresAt
  //    且批准项未全终态（批准过期但没干完 = 授权失效；全终态即 grant-consumed，
  //    由更高优先的“完成/部分完成”呈现，不算失效）
  if ((hasValidDeadline && now > record.deadlineAt && !record.answers)
    || (record.approval && now > record.approval.expiresAt && !allApprovedTerminal)) {
    return "expired";
  }
  // 6. 执行中：approval 存在且任一批准项 claimed（执行只发生在批准清单内）
  if (approvedItems.some((x) => !!x && x.status === "claimed")) return "executing";
  // 7. 部分完成：部分批准项 ∈{done,skipped} 且未全终态（此处批准项只可能剩
  //    done/skipped/pending——failed/verify/claimed 已被更高优先态拦截）
  if (approvedItems.some(isTerminal) && !allApprovedTerminal) return "partial";
  // 8. 已批准未执行：approval 存在且全部批准项 ∈{pending}。畸形空清单 approval（直写
  //    setApproval 可落盘；approveItems 已校验非空）不落入此态——修复循环第 1 轮·裁定②：
  //    该形态恒落“待答”（第 9 条已答要求无 approval 也不命中），属盘上垃圾数据按实际
  //    行为钉死（空清单经裁定①规整后 allApprovedTerminal/vacuous 与 length 双不命中）
  if (approvedItems.length > 0 && approvedItems.every((x) => !!x && x.status === "pending")) return "approved";
  // 9. 已答：answers 存在且无 approval（有 approval 的已答记录由批准域状态呈现）
  if (record.answers && !record.approval) return "answered";
  // 10. 待答：其余（新记录、question 未答、畸形形态兜底）
  return "pending";
}

// ---------- 列表查询：读盘推导，对损坏文件免疫 ----------
// 同一次调用内取单一 now 作为整份列表的推导基准（快照一致，避免遍历中途时钟前移
// 导致相邻记录状态基准不同）；逐次调用重新取值，不跨调用缓存（无内存状态）。
export function listDecisions(filter?: { sessionKey?: string }): Array<DecisionRecord & { state: DecisionState }> {
  const now = serviceNow();
  let names: string[];
  try {
    names = readdirSync(join(DECISION_DIR(), "records"));
  } catch {
    return []; // records/ 目录尚不存在 → 无记录
  }
  const out: Array<DecisionRecord & { state: DecisionState }> = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue; // 跳过 tmp 中间文件（.tmp-* 不以 .json 结尾）
    const record = loadDecisionRecord(name.replace(/\.json$/, ""));
    if (!record) continue; // 半截 JSON / 非对象 → 跳过不抛错（宁空勿崩）
    if (filter?.sessionKey !== undefined && record.origin?.session !== filter.sessionKey) continue;
    out.push({ ...record, state: deriveDecisionState(record, now) });
  }
  return sortByDeadline(out);
}

/** listSessionDecisions = listDecisions({sessionKey}) 便捷封装，按 origin.session 匹配 */
export function listSessionDecisions(sessionKey: string): Array<DecisionRecord & { state: DecisionState }> {
  return listDecisions({ sessionKey });
}

/** 排序：无 deadline（缺失/NaN）排最前，其余按 deadlineAt 升序（稳定排序，同值保持读盘序） */
function sortByDeadline(list: Array<DecisionRecord & { state: DecisionState }>): Array<DecisionRecord & { state: DecisionState }> {
  const withDeadline = list.map((entry) => ({
    entry,
    dl: typeof entry.deadlineAt === "number" && Number.isFinite(entry.deadlineAt) ? entry.deadlineAt : null,
  }));
  withDeadline.sort((a, b) => {
    if (a.dl === null && b.dl === null) return 0;
    if (a.dl === null) return -1; // 无 deadline 排最前
    if (b.dl === null) return 1;
    return a.dl - b.dl;
  });
  return withDeadline.map((x) => x.entry);
}
