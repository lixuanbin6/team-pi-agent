// provider-store.ts — pi 供应商/模型目录（models-store.json 只读目录 + auth.json 密钥读写）
// 不自建 provider 存储——pi 的 models-store.json 是模型目录（只读），auth.json 是密钥（读写）
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { AGENT_DIR, AUTH_FILE, MODELS_FILE, MODELS_CONFIG_FILE } from "./paths";
import { modelEndpoints, parseModelList, toStoredModels, type ProviderApi } from "../provider-models";
import { loadStore } from "../models";

export interface ProviderInfo { name: string; hasKey: boolean; baseUrl?: string; api: ProviderApi; models: { id: string; name: string; reasoning: boolean }[] }

export function listProviders(): ProviderInfo[] {
  const auth = existsSync(AUTH_FILE) ? JSON.parse(readFileSync(AUTH_FILE, "utf8")) : {};
  const store = existsSync(MODELS_FILE) ? JSON.parse(readFileSync(MODELS_FILE, "utf8")) : {};
  const config = existsSync(MODELS_CONFIG_FILE) ? JSON.parse(readFileSync(MODELS_CONFIG_FILE, "utf8")) : { providers: {} };
  const names = new Set([...Object.keys(auth), ...Object.keys(store), ...Object.keys(config.providers ?? {})]);
  return [...names].filter((n) => n !== "schemaVersion").map((name) => ({
    name,
    hasKey: Boolean(auth[name]?.key),
    baseUrl: config.providers?.[name]?.baseUrl ?? store[name]?.models?.[0]?.baseUrl,
    api: (config.providers?.[name]?.api ?? store[name]?.models?.[0]?.api ?? "openai-completions") as ProviderApi,
    models: (store[name]?.models ?? config.providers?.[name]?.models ?? []).map((m: any) => ({ id: m.id, name: m.name ?? m.id, reasoning: Boolean(m.reasoning), contextWindow: m.contextWindow, maxTokens: m.maxTokens })),
  }));
}

export function saveProviderKey(name: string, apiKey: string): void {
  if (!/^[a-z0-9_-]+$/i.test(name)) throw new Error("供应商名仅限字母数字-_");
  const auth = existsSync(AUTH_FILE) ? JSON.parse(readFileSync(AUTH_FILE, "utf8")) : {};
  auth[name] = { type: "api_key", key: apiKey };
  writeFileSync(AUTH_FILE, JSON.stringify(auth, null, 2));
}

export function writeCustomProviderConfig(name: string, baseUrl: string, models: ReturnType<typeof toStoredModels>, api: ProviderApi = "openai-completions") {
  const config = existsSync(MODELS_CONFIG_FILE) ? JSON.parse(readFileSync(MODELS_CONFIG_FILE, "utf8")) : { providers: {} };
  config.providers ??= {};
  const openAICompat = api === "openai-completions" ? {
    supportsFinishReason: false,
    supportsUsageInStreaming: false,
  } : undefined;
  config.providers[name] = {
    ...(config.providers[name] ?? {}),
    baseUrl: baseUrl.replace(/\/+$/, ""),
    api,
    ...(openAICompat ? { compat: { ...(config.providers[name]?.compat ?? {}), ...openAICompat } } : {}),
    models: models.map(({ id, name: modelName, reasoning, input, ...rest }) => ({ id, name: modelName, reasoning, input, ...rest })),
  };
  writeFileSync(MODELS_CONFIG_FILE, JSON.stringify(config, null, 2));
}

export async function discoverProviderModels(baseUrl: string, apiKey: string, api: ProviderApi): Promise<{ endpoint: string; baseUrl: string; models: string[] }> {
  if (api === "anthropic-messages") throw new Error("Anthropic Messages 没有标准模型列表接口，请手动添加模型");
  const errors: string[] = [];
  for (const endpoint of modelEndpoints(baseUrl)) {
    try {
      const response = await fetch(endpoint, {
        headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) { errors.push(`${endpoint}: HTTP ${response.status}`); continue; }
      const ids = parseModelList(await response.json());
      if (!ids.length) { errors.push(`${endpoint}: 未返回模型`); continue; }
      return { endpoint, baseUrl: endpoint.slice(0, -"/models".length), models: ids };
    } catch (e: any) { errors.push(`${endpoint}: ${e.message}`); }
  }
  throw new Error(`获取模型失败：${errors.join("；")}`);
}

export async function refreshProviderModels(name: string): Promise<{ endpoint: string; models: string[] }> {
  const providers = listProviders();
  const provider = providers.find((x) => x.name === name);
  if (!provider) throw new Error(`未知供应商 ${name}`);
  if (!provider.hasKey) throw new Error(`供应商 ${name} 未配置密钥`);
  if (!provider.baseUrl) throw new Error(`供应商 ${name} 未配置 baseUrl`);
  if (provider.api === "anthropic-messages") throw new Error("Anthropic Messages 没有标准模型列表接口，请手动添加模型");

  const auth = JSON.parse(readFileSync(AUTH_FILE, "utf8"));
  const discovered = await discoverProviderModels(provider.baseUrl, auth[name].key, provider.api);
  const store = loadStore(MODELS_FILE);
  const stored = toStoredModels(name, discovered.baseUrl, discovered.models, provider.api);
  store[name] = { ...(store[name] ?? {}), models: stored, checkedAt: Date.now() };
  writeFileSync(MODELS_FILE, JSON.stringify(store, null, 2));
  writeCustomProviderConfig(name, discovered.baseUrl, stored, provider.api);
  return { endpoint: discovered.endpoint, models: stored.map((m) => m.id) };
}
