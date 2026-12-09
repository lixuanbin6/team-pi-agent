// v8-P3：NAV 从 App.tsx 抽出（stores/ui 的 Tab 类型在此消费；快捷键 1-9 也用它）
// U3 设置中心聚合：11 tab → 高频 3 页（工作流/对话/会话）+ 设置（聚合页，左窄导航右 section）。
// 原 8 个低频页降级为 SettingsSection，从设置中心左栏进入；旧 hash（#/providers 等）仍可深链（见 stores/ui.ts）。
export type Tab = "board" | "chat" | "convs" | "settings";

// 设置中心 8 个分区（顺序即左栏顺序；id 沿用旧 Tab，深链/书签不失效）
export type SettingsSection = "schedule" | "mcp" | "memory" | "knowledge" | "providers" | "skills" | "roles" | "wecom";

export const SETTINGS_SECTIONS: { id: SettingsSection; label: string; desc: string }[] = [
  { id: "mcp", label: "MCP", desc: "项目级 extension 连接器" },
  { id: "providers", label: "供应商", desc: "AI 模型供应商与密钥" },
  { id: "skills", label: "技能", desc: "pi-workflows 团队技能库" },
  { id: "roles", label: "角色", desc: "指定角色与边界（工具/模型/人设，可配置）" },
  { id: "wecom", label: "频道", desc: "企微智能机器人双向消息（WS 长连接，可配置）" },
  { id: "memory", label: "记忆", desc: "项目级 mem0 记忆库与配置" },
  { id: "knowledge", label: "知识库", desc: "功能知识索引与文档（按项目区分）" },
  { id: "schedule", label: "定时任务", desc: "定时触发只读智能体" },
];

export const isSettingsSection = (v: string): v is SettingsSection =>
  SETTINGS_SECTIONS.some((s) => s.id === v);

export const NAV: { id: Tab; no: string; label: string; desc: string }[] = [
  { id: "board", no: "01", label: "工作流", desc: "工单是主角，角色是阶段执行器" },
  { id: "chat", no: "02", label: "对话", desc: "会话钉定工单与 worktree" },
  { id: "convs", no: "03", label: "会话", desc: "独立对话：不关联工单的多话题会话（v11）" },
  { id: "settings", no: "04", label: "设置", desc: "MCP · 供应商 · 技能 · 角色 · 频道 · 记忆 · 知识库 · 定时任务" },
];
