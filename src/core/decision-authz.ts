// decision-authz.ts — 授权范围校验（统一决策阶段一·任务 4，验证重点：范围授权）
//
// 规格锚点："回答只提供信息，任何字句都不签发授权"——授权仅来自 approveItems 这一个
// 显式批准动作，回答文本无论措辞如何都到不了落盘层；"仅允许匹配该清单的操作"——
// 逐 item 核对清单成员与 kind；"已批准后最多 30 分钟且完成即失效"——失效范围是批准
// 清单本身（控制者裁决，修复第 1 轮）：approval.itemIds 对应 items 全部终态即失效，
// 未批准的 pending item 不让已完成授权永久存活；"逐次核对服务时间"。
//
// 控制者裁决（任务 1 审查，落实"删除重建不得继承""名单变化不能转移旧批准"）：
// approveItems 签发前必须核验 ①by 是当前存活账号——liveOperatorOfId 反查出现存
// operator 且 accountIdOf(operator) 恰为 by（被删账号即使编号残留在名单里也不能签发，
// 先反查后复核，换绑/删除在两步间发生也会被拒，fail-closed）；②canApprove(
// record.workspace, by) 为 true。两条任一不满足返回 false 且不落盘。
//
// 全局约束：本模块无任何模块级内存状态（GRANT_TTL_MS 为常量，不承载决策数据），
// 判定即读盘、签发经 decision-store 的 setApproval 原子落盘（tmp+rename）；判定
// 顺序按接口注释短路，逐次调 serviceNow() 取服务时间，不信任本地时钟单调。
import { loadDecisionRecord, setApproval, setItemStatus, serviceNow, type DecisionRecord } from "./decision-store";
import { accountIdOf, canApprove, liveOperatorOfId } from "./decision-accounts";

const GRANT_TTL_MS = 30 * 60_000; // 已批准后最多 30 分钟

export function approveItems(id: string, by: string, itemIds: string[], now: number): boolean {
  const record = loadDecisionRecord(id);
  if (!record) return false;
  // 阶段二任务 1·签发前置校验（必带项③，接口节已定）：itemIds 非空且每一项 ∈ record.items，
  // 否则 false 不落盘——防幽灵清单：批准记录中不存在的 item 毫无意义，还会让 grant-consumed
  // 判定失真；校验前置于存活/名单核验（不读盘即可拒，廉价输入先拒）
  if (itemIds.length === 0) return false;
  const known = new Set(record.items.map((x) => x.itemId));
  if (!itemIds.every((x) => known.has(x))) return false;
  // 阶段三终审修复 2（fail-closed）：批准侧同样受期限约束——超期 pending 记录不得签发并触发
  // 执行（规格明文「过期需新请求」；submitAnswers 对过期是 410，批准侧放行=同一时间边界
  // 两套语义）。恰好到期仍有效（晚于才过期），与 submitAnswers 边界一致；deadlineAt 缺失
  // （旧记录形态）不拦——过期关卡由 id 格式闸与 store 层约束兜底，此处与路由预判同表达式。
  if (record.deadlineAt && now > record.deadlineAt) return false;
  // 裁决①：by 必须是当前存活账号（反查现存 operator，再经 accountIdOf 复核映射恰为 by）
  const operator = liveOperatorOfId(by);
  if (!operator || accountIdOf(operator) !== by) return false;
  // 裁决②：by 必须列入该记录工作区的批准名单
  if (!canApprove(record.workspace, by)) return false;
  // 仅此显式动作签发授权；expiresAt = now + 30 * 60_000；经 setApproval 原子落盘后返回 true
  if (!setApproval(id, { by, at: now, itemIds: [...itemIds], expiresAt: now + GRANT_TTL_MS })) return false;
  // 阶段三终审修复 3(b)：显式 itemIds 含 verify/failed 项 → 批准同时重置为 pending。这是规格
  // 定义的恢复路径（「人工核实需记录证据，确认未写入后重新批准」）——重批对终态项曾是
  // no-op（执行器终态 skip、run 409「不可原地重试」），「确认未写入后重新批准」成空文。
  // 人工显式动作，不违背「绝不自动重发」：隐式缺省清单=全部 pending，天然不含终态项，
  // done/skipped 即使显式点名也不重置（同一条目绝不二次发起，审查重点②）。
  // 落盘惯例：路由层经 guardedWrite 包整个 approveItems（本函数内 setItemStatus 在临界区内
  // 直写，与 setApproval 同块串行）；先签发后重置——签发失败即 return false 保持「false 且
  // 不落盘」契约；重置失败（记录消失）不回滚签发，宁可多一次显式重批，不造假成功。
  for (const itemId of itemIds) {
    const it = record.items.find((x) => x.itemId === itemId);
    if (it && (it.status === "verify" || it.status === "failed")) setItemStatus(id, itemId, "pending");
  }
  return true;
}

export function checkActionAllowed(
  record: DecisionRecord,
  itemId: string,
  action: { kind: string },
): { allowed: true } | { allowed: false; reason: "cancelled" | "no-approval" | "not-in-list" | "grant-expired" | "grant-consumed" | "clock-invalid" } {
  // 0. 已取消 → cancelled（阶段二任务 1·取消即终止）：批准残留也不放行，与十态"撤销"
  //    最高优先一致——已成功项不回退（盘上批准保留）但不再可用于放行任何动作
  if (record.cancelled) return { allowed: false, reason: "cancelled" };
  // 1. 无 approval → no-approval（回答文本永不能产生 approval，天然被此处拦截）
  if (!record.approval) return { allowed: false, reason: "no-approval" };
  // 2. item 不在 approval.itemIds 或 kind 不符 → not-in-list（批准 A 不能借去做 B）
  const item = record.items.find((x) => x.itemId === itemId);
  if (!item || !record.approval.itemIds.includes(itemId) || item.kind !== action.kind) {
    return { allowed: false, reason: "not-in-list" };
  }
  const now = serviceNow(); // 逐次按服务时间核对，不信任本地时钟单调
  // 3. 时钟回拨（now < 批准时刻）→ clock-invalid，不复活授权
  if (now < record.approval.at) return { allowed: false, reason: "clock-invalid" };
  // 4. 超过 30 分钟 → grant-expired（恰好到期仍有效，与 submitAnswers 到期语义一致）
  if (now > record.approval.expiresAt) return { allowed: false, reason: "grant-expired" };
  // 5. 批准清单（approval.itemIds）对应 items 全部 ∈ {done, skipped} → grant-consumed
  //    （完成即失效，按批准清单判定——控制者裁决，修复第 1 轮；清单引用记录中不存在
  //    的 item 时按未终态处理，fail-closed 不抛错）
  if (
    record.approval.itemIds
      .map((approvedId) => record.items.find((x) => x.itemId === approvedId))
      .every((x) => !!x && (x.status === "done" || x.status === "skipped"))
  ) {
    return { allowed: false, reason: "grant-consumed" };
  }
  return { allowed: true };
}
