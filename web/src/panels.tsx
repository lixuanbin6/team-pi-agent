// v8-P2：六页拆到 features/，本文件只做兼容 re-export（App.tsx 导入面不变）
export { Schedule } from "./features/schedule";
export { MemoryPanel } from "./features/memory";
export { KnowledgePanel } from "./features/knowledge";
export { McpPanel, PluginsPanel } from "./features/mcp";
export { AgentsWsPanel } from "./features/agents"; // PLAN-AGENTS-WS 阶段 2：智能体工作区分区
export { DeployConfigPanel } from "./features/deploy"; // PLAN-DEPLOY-CONFIG-UI 阶段 2：发布配置分区
export { Providers } from "./features/providers";
export { SkillsPanel } from "./features/skills";
