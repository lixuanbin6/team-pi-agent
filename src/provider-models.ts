export function modelEndpoints(baseUrl: string): string[] {
  const base = baseUrl.replace(/\/+$/, "");
  return base.endsWith("/v1") ? [`${base}/models`] : [`${base}/v1/models`, `${base}/models`];
}

export function parseModelList(payload: any): string[] {
  const rows = Array.isArray(payload) ? payload : payload?.data ?? payload?.models ?? [];
  const ids = rows.map((x: any) => typeof x === "string" ? x : x?.id ?? x?.name).filter((x: any): x is string => typeof x === "string" && x.length > 0);
  return [...new Set<string>(ids)];
}

const reasoningModel = (id: string) => /(^|[-_.])(o[134]|gpt-5|reason|think)/i.test(id);

const unsupportedChatModel = (id: string) => /(image|embedding|audio|tts|whisper|moderation)/i.test(id);

export type ProviderApi = "openai-completions" | "openai-responses" | "anthropic-messages";

// 模型输入能力（2026-12-02 实测校准）：
// - zai coding 端点（api.z.ai/api/coding/paas/v4）chat/completions 实测接受 image_url + data URI（GLM-5.4 正确识别 1x1 红色 PNG），
//   此前目录批量写入的 input:["text"] 导致粘贴图在 pi-ai transformMessages 阶段被替换成占位文本（"image omitted"）——元数据缺陷，非端点不支持。
// - GLM 系与 gpt 多模态家族按 id 前缀保守判定：glm*/gpt-4o/gpt-5*/o[134] 记 image；纯文本端点模型不吃 image_url 会 400，
//   所以只对已知多模态家族放行，未知家族保持 ["text"] 保守（可后续按 provider 维度扩表）。
const visionModel = (id: string) => /^(glm|gpt-4o|gpt-5|o[134])/i.test(id);
const modelInput = (id: string) => visionModel(id) ? ["text", "image"] : ["text"];

export function toStoredModels(provider: string, baseUrl: string, ids: string[], api: ProviderApi = "openai-completions",
  overrides: Record<string, { contextWindow?: number; maxTokens?: number }> = {}) {
  return ids.filter((id) => !unsupportedChatModel(id)).map((id) => ({
    id,
    name: id,
    api,
    provider,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    reasoning: reasoningModel(id),
    input: modelInput(id),
    ...(overrides[id] ?? {}),
  }));
}

// 未知模型给保守默认（pi 对 contextWindow=0/undefined 不做压缩/溢出判断，长对话会硬撞 400）
export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_TOKENS = 32_768;

export function normalizeContext(m: { contextWindow?: number; maxTokens?: number }) {
  return {
    contextWindow: Number(m.contextWindow) > 0 ? Number(m.contextWindow) : DEFAULT_CONTEXT_WINDOW,
    maxTokens: Number(m.maxTokens) > 0 ? Number(m.maxTokens) : DEFAULT_MAX_TOKENS,
  };
}
