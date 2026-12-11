// ContractWaiverButton.tsx — P3.1 契约一致性硬闸的「逃生口」页面入口（此前只有 POST /meta 接口没有页面）。
// 安静行内按钮：仅当 contractGateFail(t)（done + 最近审查 FAIL + 原因含契约机器闸字样）时出现；
// 点击先 uiConfirm 说明影响（下一次审查放行契约外端点；回炉 developing 自动作废并通知），确认后 POST /meta。
// 已设置（contractWaiver=true）→ 按钮变「已确认（确认人 · 时间）」，再点=撤销（contractWaiver:false）。
// 列表/看板两个视图共用（TicketList 行操作区、Board 工单卡操作行）；组件自停冒泡，不触发卡片选中。
import { api } from "../api";
import { contractGateFail, type Ticket } from "../model";
import { uiConfirm } from "../ui";
import { useApp } from "../state/AppContext";

export function ContractWaiverButton({ t }: { t: Ticket }) {
  const { onError, onRefresh } = useApp();
  if (!contractGateFail(t)) return null;
  const toggle = async () => {
    const ok = t.contractWaiver
      ? await uiConfirm(`撤除工单 ${t.id} 的「有意新增端点」确认？\n撤后重推审查时，契约一致性硬闸将重新拦截契约外端点。`, {})
      : await uiConfirm(`确认工单 ${t.id} 的契约外端点为「有意新增、等后端补契约」？\n影响：下一次审查的契约一致性机器闸将放行这些端点（附录仍留依据供复核）；工单回炉「开发中」后本确认自动作废并发通知；确认人/时间将落审计台账。`, { danger: true });
    if (!ok) return;
    try {
      await api("/meta", { id: t.id, contractWaiver: !t.contractWaiver });
      await onRefresh();
    } catch (e: any) { onError(e.message); }
  };
  // 已确认态展示「确认人 · 时间」（contractWaiverBy/At 由后端 /meta 落盘，GET /state 透传）
  const when = t.contractWaiverAt ? new Date(t.contractWaiverAt).toLocaleString() : "";
  const who = [t.contractWaiverBy, when].filter(Boolean).join(" · ");
  return <button
    className={`ws-add waiver-btn${t.contractWaiver ? " waiver-on" : ""}`}
    title={t.contractWaiver ? `已确认契约外端点放行（${who || "确认人未知"}）——点击撤销，硬闸恢复拦截` : "确认有意新增端点、等后端补契约（逃生口：下一次审查放行契约外端点，回炉后自动作废）"}
    onClick={(e) => { e.stopPropagation(); toggle(); }}
  >{t.contractWaiver ? `已确认${who ? `（${who}）` : ""}` : "确认有意新增端点"}</button>;
}
