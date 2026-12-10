// provider-store.ts — pi 供应商/模型目录（models-store.json 只读目录 + auth.json 密钥读写）
// 不自建 provider 存储——pi 的 models-store.json 是模型目录（只读），auth.json 是密钥（读写）
// TEAM-DEPLOY A3：authPath 可注入（per-user auth：auth-{operator}.json；缺省 AUTH_FILE=legacy 兼容）
import { readFileSync, writeFileSync, existsSync, chmodSync, renameSync } from "node:fs";
import { join } from "node:path";
import { AGENT_DIR, AUTH_FILE, MODELS_FILE, MODELS_CONFIG_FILE, WF_ROOT } from "./paths";
import { modelEndpoints, parseModelList, toStoredModels, type ProviderApi } from "../provider-models";
import { loadStore } from "../models";

export interface ProviderInfo { name: string; hasKey: boolean; baseUrl?: string; api: ProviderApi; custom: boolean; models: { id: string; name: string; reasoning: boolean }[]; lastTest?: ProviderTestResult }

// ---------- F3 连接测试：抽样 + 结果持久化 ----------
// 结果按供应商存最近一次（models-store.json 该供应商条目的 lastTest 节，带时间戳）；GET /providers 经 listProviders 透出。
export interface ProviderTestModelResult { id: string; ok: boolean; ms?: number; error?: string }
export interface ProviderTestResult { at: string; total: number; passed: number; models: ProviderTestModelResult[] }

/** 抽样：最多 3 个模型（首/中/末，偶数取中位偏后），去重保序；无目录回退 ["custom"]（保持旧连通性探测行为） */
export function sampleProviderModels(models: { id: string }[]): string[] {
  if (!models.length) return ["custom"];
  if (models.length <= 3) return models.map((m) => m.id);
  return [...new Set([models[0].id, models[Math.floor(models.length / 2)].id, models[models.length - 1].id])];
}

/** 纯函数：把一次测试结果并进 store 副本（不落盘，不改入参）——单测只允许走这里，杜绝写穿生产 models-store */
export function planApplyTestResult(store: Record<string, any>, name: string, result: ProviderTestResult): Record<string, any> {
  return { ...store, [name]: { ...(store[name] ?? {}), lastTest: result } };
}

/** 生产执行器：读真源 → 纯函数 → 原子落盘。临时文件 + rename（对齐 saveSched——写中途 kill 不留半截 JSON，
 *  并发读只会看到旧或新完整文件， BATCH-EXEC 任务 3.5）。每次保存都重读整包再合并：两次不同供应商的保存
 *  不互覆对方 lastTest。file 参数供测试注入临时文件（纪律：单测严禁直写真 models-store.json）。 */
export function saveProviderTestResult(name: string, result: ProviderTestResult, file: string = MODELS_FILE): void {
  const store = loadStore(file);
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify(planApplyTestResult(store, name, result), null, 2));
  renameSync(tmp, file);
}

export interface ProviderStoreOpts { /** 密钥文件（A3 per-user：auth-{operator}.json）；缺省全局 auth.json */ authPath?: string }

// F1-2：读路径容错——auth/models-store/models.json 任一损坏不再把 GET /providers、/providers/test 炸成 500，
// 按空配置降级 + 日志留痕（修复文件后自动恢复）；写入路径仍fail-fast并带清晰错误信息。
const readJsonSafe = (file: string, label: string): any => {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}; }
  catch (e) { console.error(`[provider] ${label}(${file}) 解析失败，已按空配置降级：${(e as Error).message}`); return {}; }
};

export function listProviders(opts?: ProviderStoreOpts): ProviderInfo[] {
  const authPath = opts?.authPath ?? AUTH_FILE;
  const auth = readJsonSafe(authPath, "auth.json");
  const store = readJsonSafe(MODELS_FILE, "models-store.json");
  const config = readJsonSafe(MODELS_CONFIG_FILE, "models.json");
  const names = new Set([...Object.keys(auth), ...Object.keys(store), ...Object.keys(config.providers ?? {})]);
  return [...names].filter((n) => n !== "schemaVersion").map((name) => ({
    name,
    hasKey: Boolean(auth[name]?.key),
    baseUrl: config.providers?.[name]?.baseUrl ?? store[name]?.models?.[0]?.baseUrl,
    api: (config.providers?.[name]?.api ?? store[name]?.models?.[0]?.api ?? "openai-completions") as ProviderApi,
    custom: Boolean(config.providers?.[name]),
    models: (store[name]?.models ?? config.providers?.[name]?.models ?? []).map((m: any) => ({ id: m.id, name: m.name ?? m.id, reasoning: Boolean(m.reasoning), contextWindow: m.contextWindow, maxTokens: m.maxTokens })),
    // F3：最近一次连接测试结果（无则缺省——后向兼容，旧客户端忽略该字段）
    lastTest: store[name]?.lastTest,
  }));
}

export function saveProviderKey(name: string, apiKey: string, opts?: ProviderStoreOpts): void {
  if (!/^[a-z0-9_-]+$/i.test(name)) throw new Error("供应商名仅限字母数字-_");
  const authPath = opts?.authPath ?? AUTH_FILE;
  const auth = readJsonSafe(authPath, "auth.json");
  auth[name] = { type: "api_key", key: apiKey };
  writeFileSync(authPath, JSON.stringify(auth, null, 2));
  // F1-2：auth 全是明文密钥，落盘后收紧为 0600（此前继承 umask，组/其他用户可读）。per-user 文件同样收紧
  try { chmodSync(authPath, 0o600); } catch (e) { console.error(`[provider] auth chmod 失败：${(e as Error).message}`); }
}

export function writeCustomProviderConfig(name: string, baseUrl: string, models: ReturnType<typeof toStoredModels>, api: ProviderApi = "openai-completions") {
  const config = readJsonSafe(MODELS_CONFIG_FILE, "models.json");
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

// ---------- 供应商删除 ----------
const stripLevel = (entry: string) => entry.includes(":") ? entry.slice(0, entry.indexOf(":")) : entry;

// 引用检查：删除前拦——①角色模型链前缀引用 ②无前缀但「仅该供应商提供」的模型 id ③内核默认 defaultProvider/defaultModel。
// roles/settings/catalog 可注入（测试用）；缺省读真源（roles.json / settings.json / listProviders 合并目录）。
export function providerUsages(
  name: string,
  opts?: { roles?: Record<string, { model?: string }>; settings?: { defaultProvider?: string; defaultModel?: string }; catalog?: Record<string, { models?: { id: string }[] }> },
): { where: string; detail: string }[] {
  const roles = opts?.roles ?? (() => { try { return JSON.parse(readFileSync(join(WF_ROOT, "roles.json"), "utf8")); } catch { return {}; } })();
  const settings = opts?.settings ?? (() => { try { return existsSync(join(AGENT_DIR, "settings.json")) ? JSON.parse(readFileSync(join(AGENT_DIR, "settings.json"), "utf8")) : {}; } catch { return {}; } })();
  const catalog: Record<string, { models?: { id: string }[] }> = opts?.catalog ?? Object.fromEntries(listProviders().map((p) => [p.name, { models: p.models }]));
  const out: { where: string; detail: string }[] = [];
  const idsOf = (prov: string) => new Set((catalog[prov]?.models ?? []).map((m) => m.id));
  const offeredElsewhere = (id: string) => Object.keys(catalog).some((p) => p !== name && p !== "schemaVersion" && idsOf(p).has(id));
  for (const [roleName, role] of Object.entries(roles ?? {})) {
    const chain = String((role as any)?.model ?? "");
    if (!chain) continue;
    for (const entry of chain.split(",").map((x) => x.trim()).filter(Boolean)) {
      const mid = stripLevel(entry);
      const slash = mid.indexOf("/");
      if (slash > 0 && mid.slice(0, slash) === name) { out.push({ where: "角色", detail: `${roleName} → ${entry}` }); break; }
      if (slash < 0 && idsOf(name).has(mid) && !offeredElsewhere(mid)) { out.push({ where: "角色", detail: `${roleName} → ${entry}（仅本供应商提供）` }); break; }
    }
  }
  if (settings?.defaultProvider === name) out.push({ where: "内核默认", detail: `defaultProvider=${name}` });
  const dm = String(settings?.defaultModel ?? "");
  if (dm) {
    const slash = dm.indexOf("/");
    if (slash > 0 && dm.slice(0, slash) === name) out.push({ where: "内核默认", detail: `defaultModel=${dm}` });
    else if (slash < 0 && idsOf(name).has(dm) && !offeredElsewhere(dm)) out.push({ where: "内核默认", detail: `defaultModel=${dm}（仅本供应商提供）` });
  }
  return out;
}

// 删除自定义供应商：目录（models-store）+ 密钥（auth）+ 自定义配置（models.json providers 节）一起摘。
// 内置供应商（pi 注册表定义，无自定义配置节）拒删；未知供应商拒删。
export function deleteProvider(name: string, opts?: ProviderStoreOpts): { removed: string[] } {
  if (!/^[a-z0-9_-]+$/i.test(name)) throw new Error("供应商名仅限字母数字-_");
  const authPath = opts?.authPath ?? AUTH_FILE;
  if (!listProviders(opts).some((x) => x.name === name)) throw new Error(`未知供应商 ${name}`);
  const config = readJsonSafe(MODELS_CONFIG_FILE, "models.json");
  if (!config.providers?.[name]) throw new Error(`${name} 是内置供应商（由 pi 注册表定义），不可删除`);
  const removed: string[] = [];
  const store = loadStore(MODELS_FILE);
  if (store[name]) { delete store[name]; writeFileSync(MODELS_FILE, JSON.stringify(store, null, 2)); removed.push("模型目录"); }
  if (existsSync(authPath)) {
    const auth = JSON.parse(readFileSync(authPath, "utf8"));
    if (auth[name]) { delete auth[name]; writeFileSync(authPath, JSON.stringify(auth, null, 2)); removed.push("密钥"); }
  }
  delete config.providers[name];
  writeFileSync(MODELS_CONFIG_FILE, JSON.stringify(config, null, 2));
  removed.push("自定义配置");
  return { removed };
}

// ---------- 未配置供应商清理 ----------
// pi 内置注册表运行时会把整表模型目录写进 models-store.json（无密钥也写目录），/providers 列表因此混入大量不可用条目。
// 只摘「无密钥且非自定义」的目录条目：不碰 auth.json、不碰 models.json 自定义节（custom 永远保留），
// 逐个过 providerUsages 引用检查（角色模型链/内核默认），被引用的跳过并上报。
// 【纯函数】planPruneUnconfigured 不碰文件系统：传入什么目录就改什么对象，永不落盘——单测只允许走这里。
// （教训：此前注入 store 的单测会连带写真实 MODELS_FILE，夹具数据 2026-12-02 写穿生产目录，glm-5.4 等模型一度消失。）
export function planPruneUnconfigured(
  input: {
    auth: Record<string, { key?: string } | undefined>;
    store: Record<string, any>;
    custom: Record<string, unknown>;
    roles?: Record<string, { model?: string }>;
    settings?: { defaultProvider?: string; defaultModel?: string };
  },
): { pruned: string[]; skipped: { name: string; reason: string }[]; store: Record<string, any> } {
  const { auth, custom } = input;
  const store = input.store;
  const pruned: string[] = [];
  const skipped: { name: string; reason: string }[] = [];
  for (const name of Object.keys(store)) {
    if (name === "schemaVersion") continue;
    if (Boolean(auth[name]?.key)) continue; // 已配置密钥 → 保留
    if (custom[name]) continue;             // 自定义供应商（含未填 key 的新建中间态）→ 保留
    const usages = providerUsages(name, { roles: input.roles, settings: input.settings, catalog: store });
    if (usages.length) { skipped.push({ name, reason: usages.map((u) => `${u.where} ${u.detail}`).join("；") }); continue; }
    delete store[name];
    pruned.push(name);
  }
  return { pruned, skipped, store };
}

// 生产执行器：读真源 → 纯函数 → 有摘除才写盘。注入 fixtures（opts.store）时不可能走到这里，杜绝再次写穿。
export function pruneUnconfiguredProviders(): { pruned: string[]; skipped: { name: string; reason: string }[] } {
  const auth = existsSync(AUTH_FILE) ? JSON.parse(readFileSync(AUTH_FILE, "utf8")) : {};
  const store = loadStore(MODELS_FILE) as Record<string, any>;
  const config = existsSync(MODELS_CONFIG_FILE) ? JSON.parse(readFileSync(MODELS_CONFIG_FILE, "utf8")) : { providers: {} };
  const r = planPruneUnconfigured({ auth, store, custom: config.providers ?? {} });
  if (r.pruned.length) writeFileSync(MODELS_FILE, JSON.stringify(r.store, null, 2));
  return { pruned: r.pruned, skipped: r.skipped };
}

export async function refreshProviderModels(name: string, opts?: ProviderStoreOpts): Promise<{ endpoint: string; models: string[] }> {
  const providers = listProviders(opts);
  const provider = providers.find((x) => x.name === name);
  if (!provider) throw new Error(`未知供应商 ${name}`);
  if (!provider.hasKey) throw new Error(`供应商 ${name} 未配置密钥`);
  if (!provider.baseUrl) throw new Error(`供应商 ${name} 未配置 baseUrl`);
  if (provider.api === "anthropic-messages") throw new Error("Anthropic Messages 没有标准模型列表接口，请手动添加模型");

  const authPath = opts?.authPath ?? AUTH_FILE;
  const auth = JSON.parse(readFileSync(authPath, "utf8"));
  const discovered = await discoverProviderModels(provider.baseUrl, auth[name].key, provider.api);
  const store = loadStore(MODELS_FILE);
  const stored = toStoredModels(name, discovered.baseUrl, discovered.models, provider.api);
  store[name] = { ...(store[name] ?? {}), models: stored, checkedAt: Date.now() };
  writeFileSync(MODELS_FILE, JSON.stringify(store, null, 2));
  writeCustomProviderConfig(name, discovered.baseUrl, stored, provider.api);
  return { endpoint: discovered.endpoint, models: stored.map((m) => m.id) };
}
