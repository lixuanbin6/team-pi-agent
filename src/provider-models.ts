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

export function toStoredModels(provider: string, baseUrl: string, ids: string[], api: ProviderApi = "openai-completions",
  overrides: Record<string, { contextWindow?: number; maxTokens?: number }> = {}) {
  return ids.filter((id) => !unsupportedChatModel(id)).map((id) => ({
    id,
    name: id,
    api,
    provider,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    reasoning: reasoningModel(id),
    input: ["text"],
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
