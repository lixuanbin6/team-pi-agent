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
