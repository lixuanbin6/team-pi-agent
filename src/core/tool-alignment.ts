// tool-alignment.ts — 工具声明 vs 实际注册对齐 + 全局会话角色边界说明（自 core/agent.ts 拆出，PLAN-v12 E 组工程收尾）
// ---------- 工具声明 vs 实际注册对齐（防呆） ----------
// 角色 role.tools 是声明（进 prompt + allowedToolNames 白名单），实际能不能用取决于 workspace.json mcp[] 是否启用对应扩展。
// 工作区没启用时 pi 不会注册那些工具，模型看到 prompt 许诺却调不到 → 只能 curl 撒 SPA。把两边对齐：prompt 只列实际可用的，缺的显式告知。
export function alignToolDecls(roleTools: (string | { name: string; ask?: boolean })[], actual: string[]): { available: string[]; missing: string[] } {
  // 别名映射与 agent.ts 工具表装配同构：bash→safe_bash（守卫版）；write→safe_write（readOnly 角色 docs 守卫版，
  // agent.ts 建 customTools 时以声明的 write 为触发、以 safe_write 之名注册）——不映射会把实际以 safe_write
  // 在册的 write 报成 missing，产生「声明但本工作区未提供: write」假告警（logbot 等 readOnly 角色逐次建会话必现）
  const declared = [...new Set(roleTools.map((x) => (typeof x === "string" ? x : x.name)).map((x) => (x === "bash" ? "safe_bash" : x === "write" ? "safe_write" : x)))];
  const actualSet = new Set(actual);
  return { available: declared.filter((t) => actualSet.has(t)), missing: declared.filter((t) => !actualSet.has(t)) };
}
export function unavailableToolsNote(missing: string[]): string {
  return missing.length
    ? `\n\n注意：以下工具在本工作区不可用（对应扩展/MCP 未启用），调用会报错，不要尝试：${missing.join("、")}。相关需求改用替代方案并向用户说明限制。`
    : "";
}

// 全局会话（__global__ / 企微 / 独立会话）的角色提示词：专属角色用自己的 systemPrompt，通用角色保留兜底文案。
//   修复：原先 isGlobal 分支无条件用通用文案，专属角色（prodlogbot/riskbot 等）的提示词在企微/全局会话里从未生效。
export function isGenericGlobalRole(role: { general?: boolean; systemPrompt?: string }): boolean {
  return !role.general && !role.systemPrompt;
}

// 专属角色在全局会话里的补充说明（cwd / 可用工具 / 缺失工具 / 只读与数据库边界）
export function globalRoleBoundaryNote(role: { readOnly?: boolean; dbx?: unknown; tools?: unknown[] }, aligned: { available: string[]; missing: string[] }): string {
  const lines = [`cwd=当前项目目录（钉定，勿越界）。`];
  if (aligned.available.length) lines.push(`可用工具按角色边界：${aligned.available.join("、")}。`);
  if (aligned.missing.length) lines.push(unavailableToolsNote(aligned.missing).trim());
  if (role.readOnly) lines.push("本角色为只读角色，禁止修改任何文件（报告只能写到 docs/ 下）。");
  if (role.dbx) lines.push("数据库访问只允许测试库的 SELECT/EXPLAIN；涉及写操作或生产库的步骤写进报告交给人工执行。");
  return lines.join("\n");
}
