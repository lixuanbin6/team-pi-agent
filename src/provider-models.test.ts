import { expect, test } from "bun:test";
import { modelEndpoints, parseModelList, toStoredModels } from "./provider-models";

test("tries OpenAI model endpoints with and without v1 suffix", () => {
  expect(modelEndpoints("https://api.example.com")).toEqual([
    "https://api.example.com/v1/models",
    "https://api.example.com/models",
  ]);
  expect(modelEndpoints("https://api.example.com/v1/")).toEqual([
    "https://api.example.com/v1/models",
  ]);
});

test("parses OpenAI model list and deduplicates ids", () => {
  expect(parseModelList({ data: [{ id: "gpt-5.6" }, { id: "gpt-5.6" }, { id: "o3" }] })).toEqual(["gpt-5.6", "o3"]);
  expect(parseModelList({ models: ["a", { name: "b" }] })).toEqual(["a", "b"]);
});

test("builds pi model entries from fetched ids", () => {
  const models = toStoredModels("gpt", "https://api.example.com/v1", ["gpt-5.6", "gpt-4o", "gpt-image-1"], "openai-completions");
  expect(models).toHaveLength(2);
  expect(models[0]).toMatchObject({ id: "gpt-5.6", provider: "gpt", api: "openai-completions", reasoning: true });
  expect(models[1].reasoning).toBe(false);
});

test("模型输入能力：glm/gpt-4o/gpt-5 家族标 image（实测 zai coding 端点接受），未知家族保守 text", () => {
  const models = toStoredModels("zai", "https://api.z.ai/api/coding/paas/v4", ["glm-5.4", "glm-5.3-flash", "glm-4.5-air", "unknown-llm-9"]);
  const byId = Object.fromEntries(models.map((m) => [m.id, m]));
  expect(byId["glm-5.4"].input).toEqual(["text", "image"]);
  expect(byId["glm-5.3-flash"].input).toEqual(["text", "image"]);
  expect(byId["glm-4.5-air"].input).toEqual(["text", "image"]);
  expect(byId["unknown-llm-9"].input).toEqual(["text"]); // 未知家族不瞎标
});

test("respects selected provider API format", () => {
  expect(toStoredModels("claude-proxy", "https://api.example.com", ["claude-sonnet-4"], "anthropic-messages")[0].api).toBe("anthropic-messages");
  expect(toStoredModels("responses-proxy", "https://api.example.com/v1", ["gpt-5.6"], "openai-responses")[0].api).toBe("openai-responses");
});

test("normalizeContext fills safe defaults; toStoredModels carries context overrides", async () => {
  const { normalizeContext, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS } = await import("./provider-models");
  expect(normalizeContext({})).toEqual({ contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS });
  expect(normalizeContext({ contextWindow: 0, maxTokens: -5 })).toEqual({ contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS });
  expect(normalizeContext({ contextWindow: 200000, maxTokens: 32768 })).toEqual({ contextWindow: 200000, maxTokens: 32768 });
  const { toStoredModels } = await import("./provider-models");
  const m = toStoredModels("gpt", "https://x/v1", ["gpt-5"], "openai-completions", { "gpt-5": { contextWindow: 400000 } })[0] as any;
  expect(m.contextWindow).toBe(400000);
});
