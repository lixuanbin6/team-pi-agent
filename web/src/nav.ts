// v8-P3：NAV 从 App.tsx 抽出（stores/ui 的 Tab 类型在此消费；快捷键 1-9 也用它）
export type Tab =
  | "board" | "chat" | "schedule" | "mcp" | "memory"
  | "knowledge" | "providers" | "skills" | "roles" | "wecom";

export const NAV: { id: Tab; no: string; label: string; desc: string }[] = [
  { id: "board", no: "01", label: "工作流", desc: "工单是主角，角色是阶段执行器" },
  { id: "chat", no: "02", label: "对话", desc: "会话钉定工单与 worktree" },
  { id: "schedule", no: "03", label: "定时任务", desc: "定时触发只读智能体" },
  { id: "mcp", no: "04", label: "MCP", desc: "项目级 extension 连接器" },
  { id: "memory", no: "05", label: "记忆", desc: "项目级 mem0 记忆库与配置" },
  { id: "knowledge", no: "06", label: "知识库", desc: "功能知识索引与文档（按项目区分）" },
  { id: "providers", no: "07", label: "供应商", desc: "AI 模型供应商与密钥" },
  { id: "skills", no: "08", label: "技能", desc: "pi-workflows 团队技能库" },
  { id: "roles", no: "09", label: "角色", desc: "指定角色与边界（工具/模型/人设，可配置）" },
  { id: "wecom", no: "--", label: "频道", desc: "企微智能机器人双向消息（WS 长连接，可配置）" },
];
