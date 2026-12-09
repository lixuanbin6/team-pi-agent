// memory-inject.ts — G4 记忆/知识按角色裁剪（治理计划 PLAN-AGENT-GOVERNANCE §6）
// 纯函数、无 IO（只读 ROLES 配置），agent.ts 与单测共用：
//   * memoryQueryFor：注入检索的 query/limit 按角色语义差异化（只读角色问口径/约定，写角色问纠偏/工作流）
//   * injectsKnowledgeIndex：日志/测试类角色不注入知识库全量索引（~百行功能指针，注入纯浪费窗口）
import { ROLES } from "./workflow";

export interface MemoryQuery { query: string; limit: number }

// 全局对话：通用 query（避免召回工单调试记忆导致开场接旧话茬）；
// 只读角色：审查/口径/环境语义，注入 4 条；写角色：约定/纠偏/工作流语义，注入 6 条。
export function memoryQueryFor(roleName: string, isGlobal: boolean): MemoryQuery {
  if (isGlobal) return { query: "长期约定 偏好 项目配置", limit: 4 };
  const role = ROLES[roleName];
  if (role?.readOnly) return { query: `${roleName} ${role.displayName ?? ""} 审查 口径 约定 环境`, limit: 4 };
  return { query: `${roleName} ${role?.displayName ?? ""} 项目约定 纠偏 工作流`, limit: 6 };
}

// 知识库全量索引只给开发/分析/审查流：logbot/prodlogbot/tester/testlog 等按名字判定跳过。
// 写法说明：按角色名语义匹配而非硬编码清单——新增同类角色（testlog/prodlogbot 类）自动生效。
export function injectsKnowledgeIndex(roleName: string): boolean {
  return !/log|test/i.test(roleName);
}
