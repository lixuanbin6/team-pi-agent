import { existsSync, readFileSync } from "node:fs";

const ORDER = ["off", "low", "medium", "high", "xhigh", "max"] as const;

export function levelsFor(store: any, provider: string, modelId: string): string[] {
  const m = store?.[provider]?.models?.find((x: any) => x.id === modelId);
  const map = m?.thinkingLevelMap;
  if (!map || !Object.keys(map).length) return [...ORDER]; // 无/空映射的 reasoning 模型 → 全档（pi 自行钳制）
  return ORDER.filter((k) => (map as any)[k] != null);
}

export const splitModelRef = (ref: string): [string | undefined, string] => {
  const i = ref.indexOf("/");
  return i < 0 ? [undefined, ref] : [ref.slice(0, i), ref.slice(i + 1)];
};

export const loadStore = (file: string) => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};

// ---- 模型选择器列表（GET /models）----
// 模型目录里不只有对话模型：供应商目录同步进来的还有 embedding / rerank / 图像 / 语音等。
// 它们出现在「选模型」下拉里，选中后一次对话就是一个 400。
//
// 只在 type 明确写着「不是 chat」时才排除。type 缺失一律算 chat：
// 生产目录 41 个模型全部没有 type 字段（pi 内置注册表与手工录入的模型都不带），
// 写成 type === "chat" 才放行会把 41 个全部滤掉、选择器直接清空。
export function isChatModel(m: { type?: unknown } | null | undefined): boolean {
  const t = typeof m?.type === "string" ? m.type.trim().toLowerCase() : "";
  return t === "" || t === "chat";
}

// 把一个供应商的模型数组整理成选择器条目；非 chat 模型被剔除。
// 只做整形与过滤，不改任何字段的含义（maxTokens 缺就是缺，不在这里补默认值——
// pi-agent-core 只在压缩摘要里读它，缺失按无上限处理，补一个数字反而会收紧上限）。
export function pickerModels(models: unknown[], levelsOf: (id: string) => string[]): { id: string; name: string; reasoning: boolean; levels: string[]; contextWindow?: number; maxTokens?: number }[] {
  const out = [];
  for (const raw of Array.isArray(models) ? models : []) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    if (typeof m.id !== "string" || !m.id) continue;
    if (!isChatModel(m as { type?: unknown })) continue;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    out.push({ id: m.id, name: typeof m.name === "string" && m.name ? m.name : m.id, reasoning: Boolean(m.reasoning), levels: levelsOf(m.id), contextWindow: num(m.contextWindow), maxTokens: num(m.maxTokens) });
  }
  return out;
}
