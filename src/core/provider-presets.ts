// provider-presets.ts — F3 供应商预设目录（厂商 → baseUrl / API 格式 / 常用模型），对齐 PLAN-MODULE-FIX F3「预设目录」
// 收录纪律：只收【仓库内已有依据】的厂商（宁少勿错）——每条 evidence 必须指向仓库内文件，单测会校验结构；
// 查不到公开默认值依据的厂商（deepseek 等，文档只有示例名没有端点）不编造、不收录。
// baseUrl 含版本段：与现网供应商配置一致（内核按 api 追加 /chat/completions、/messages 等操作路径）。
import type { ProviderApi } from "../provider-models";

export interface ProviderPreset {
  name: string;      // 供应商 ID（与 saveProviderKey 同规则：字母数字-_）
  baseUrl: string;   // 含版本段的公开默认端点
  api: ProviderApi;
  models: string[];  // 常用模型 id（预设只是模板，表单可改）
  evidence: string;  // 仓库内依据（文件 + 依据说明），UI title 与单测断言共用
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    name: "zai",
    baseUrl: "https://api.z.ai/api/coding/paas/v4",
    api: "openai-completions",
    models: ["glm-5.4", "glm-5.3-flash", "glm-5.2", "glm-4.5-air"],
    evidence: "src/provider-models.ts 端点实测注释（api.z.ai/api/coding/paas/v4）+ src/provider-models.test.ts 模型清单（glm-5.4/5.3-flash/4.5-air）+ docs/DESIGN.md 角色模型链 zai/glm-5.2",
  },
  {
    name: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    api: "anthropic-messages",
    models: ["claude-haiku-4-5"],
    evidence: ".agents/skills/huashu-design/references/react-setup.md 公开默认端点 https://api.anthropic.com/v1/messages（x-api-key + anthropic-version 头）与模型示例 claude-haiku-4-5",
  },
];
