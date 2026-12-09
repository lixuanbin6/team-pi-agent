// llm-client.ts — 轻量一次性 LLM 调用（复用现有配置通道，不自建存储）
//
// 为什么不用 agent 会话：pin 拆票建议这类「一次分类」只需要一轮 completion——开完整 AgentSession
// 要建 worktree/扩展/历史文件，太重。这里直接读 pi 的既有配置真源（MODELS_CONFIG_FILE 自定义 baseUrl /
// MODELS_FILE 目录 / AUTH_FILE 密钥），对 provider 的 /chat/completions 发一轮非流式请求。
// 不写任何配置文件——「不动真实 secret」：auth.json 只读。单测经显式 opts 注入 baseUrl/apiKey。
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { AUTH_FILE, AGENT_DIR, MODELS_FILE, MODELS_CONFIG_FILE } from "./core/paths";

export interface LlmConfig { provider: string; model: string; baseUrl: string; apiKey: string }

const readJsonSafe = (file: string): any => {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}; } catch { return {}; }
};

/** 解析 "provider/model[:thinking]"；缺省回落 settings.json 的 defaultProvider/defaultModel，再缺省 zai */
export function resolveLlmConfig(modelRef?: string): LlmConfig {
  const store = readJsonSafe(MODELS_FILE);
  const config = readJsonSafe(MODELS_CONFIG_FILE);
  const auth = readJsonSafe(AUTH_FILE);
  const settings = readJsonSafe(join(AGENT_DIR, "settings.json"));

  let provider = "";
  let model = "";
  const ref = String(modelRef ?? "").trim();
  if (ref) {
    const noThinking = ref.split(":")[0];
    const slash = noThinking.indexOf("/");
    if (slash > 0) { provider = noThinking.slice(0, slash); model = noThinking.slice(slash + 1); }
    else model = noThinking;
  }
  if (!provider) provider = String(settings.defaultProvider ?? "") || "zai";
  if (!model) model = String(settings.defaultModel ?? "") || "";

  // 模型 id 缺省 = 目录里该 provider 的第一个模型
  const catalog: any[] = store[provider]?.models ?? config.providers?.[provider]?.models ?? [];
  if (!model) model = String(catalog[0]?.id ?? "");
  if (!model) throw new Error(`LLM 配置不完整：provider=${provider} 在 models-store.json/models.json 无可用模型（PIN_SUGGEST_MODEL 可显式指定 provider/model）`);

  const baseUrl = String(config.providers?.[provider]?.baseUrl ?? store[provider]?.models?.find((m: any) => m.id === model)?.baseUrl ?? "");
  if (!baseUrl) throw new Error(`LLM 配置不完整：provider=${provider} 无 baseUrl（models.json providers 节或 models-store.json）`);
  const apiKey = String(auth[provider]?.key ?? "");
  if (!apiKey) throw new Error(`LLM 配置不完整：provider=${provider} 在 auth.json 无密钥`);
  return { provider, model, baseUrl: baseUrl.replace(/\/+$/, ""), apiKey };
}

export interface ChatOnceOpts { prompt: string; system?: string; model?: string; timeoutMs?: number; baseUrl?: string; apiKey?: string }

/** 一轮非流式 completion；HTTP 非 2xx / 空内容都抛错（调用方决定降级路径） */
export async function chatOnce(opts: ChatOnceOpts): Promise<string> {
  const cfg = resolveLlmConfig(opts.model);
  const baseUrl = opts.baseUrl ?? cfg.baseUrl;
  const apiKey = opts.apiKey ?? cfg.apiKey;
  const messages = [
    ...(opts.system ? [{ role: "system", content: opts.system }] : []),
    { role: "user", content: opts.prompt },
  ];
  const r = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: cfg.model, messages, stream: false, temperature: 0.2 }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
  });
  if (!r.ok) throw new Error(`LLM HTTP ${r.status}${opts.model ? `（${opts.model}）` : ""}`);
  const data: any = await r.json().catch(() => null);
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new Error("LLM 返回空内容");
  return text;
}
