// dispatch-ui.ts — G-R1 对话路由的前端纯逻辑（无 DOM、可单测；ConvsPage 只做弹窗与状态写入）
//
// 三态与后端 core/dispatch.ts 一一对应：answer=已由只读角色直答 / to-ticket=建票确认 / ask=角色单选。
// 这里只回答三个纯问题：要不要切视图线、候选角色怎么给、转单弹窗说什么——不碰 network/state。
export type DispatchAction = "answer" | "to-ticket" | "ask";

export interface DispatchInfo {
  action: DispatchAction;
  role?: string;          // answer=直答角色；to-ticket=建议承接角色（可空）
  reason?: string;
  candidates?: string[];  // ask：候选角色名
  fallback?: boolean;     // 降级决策（LLM 失败/超时/输出非法）
}

export type RoleLike = { displayName?: string; readOnly?: boolean };

/** answer 要切到哪个视图线：路由角色与会话当前角色不同才切（其余动作不切，返回 null） */
export function dispatchSwitchRole(d: DispatchInfo, curRole: string): string | null {
  if (d.action !== "answer") return null;
  const role = d.role ?? curRole;
  return role && role !== curRole ? role : null;
}

/** ask 的候选角色（值=角色名，标签=显示名+名）；后端没给候选时回落「只读角色 = 可直答集合」 */
export function dispatchCandidateList(d: DispatchInfo, roles: Record<string, RoleLike>): { value: string; label: string }[] {
  const names = d.candidates?.length ? d.candidates : Object.entries(roles).filter(([, r]) => r.readOnly).map(([k]) => k);
  return names.map((n) => ({ value: n, label: `${roles[n]?.displayName ?? n}（${n}）` }));
}

/** to-ticket 弹窗文案：先说边界（为什么不在对话里做），再说理由与建票后果 */
export function dispatchToTicketText(d: DispatchInfo, label: (role: string) => string): string {
  return [
    "这条是写操作类诉求，对话不直接执行（专业角色只在自己的工单阶段动手）。",
    `分类理由：${d.reason ?? "需走工单流水线"}${d.role ? `（建议承接：${label(d.role)}）` : ""}`,
    "建票后本条消息作为初始上下文进入流水线。继续？",
  ].join("\n\n");
}

/** answer 的提示语（角色标注给用户看：谁在答、为什么） */
export function dispatchAnswerNote(d: DispatchInfo, label: (role: string) => string): string {
  return `已路由至「${label(d.role ?? "")}」：${d.reason ?? "按角色边界直答"}`;
}
