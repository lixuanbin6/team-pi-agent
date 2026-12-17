// memory-hits.ts — 记忆召回计数 sidecar（TODO-MEMORY-UPGRADE §1 重要性评分）
// mem0 metadata 不回改（写入链路不动），召回次数落 WF_ROOT/memory-hits.json：{ [记忆id]: { hits, firstSeen } }。
// 时效衰减约定（审查修复）：评分上线前的存量条目大多无 metadata.createdAt，统一按 memory-inject 的中性老龄
// UNKNOWN_AGE_DAYS（45 天）计衰减——不豁免、不压新条目；首召回后 firstSeen 落地，之后靠召回次数爬回权重。
// 路径经 paths.ts 的 WF_ROOT 解析 → bun test preload 指向临时目录，测试自动隔离、不碰生产。
// 写入走「临时文件 + renameSync」原子替换：半写状态不会出现在正式文件里（rename 同目录原子）。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "./paths";

export interface MemHitCount { hits: number; firstSeen: number } // firstSeen=首次召回时间（ms），注入时效衰减用
export const MEMORY_HITS_FILE = join(WF_ROOT, "memory-hits.json");

type HitsMap = Record<string, MemHitCount>;

// 坏 JSON/半写/不存在 → 视为空（不炸、不阻断注入）；非平面对象（数组/标量）同样回退空表
const readAll = (): HitsMap => {
  try {
    const v = JSON.parse(readFileSync(MEMORY_HITS_FILE, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch { return {}; }
};

const isHitsCount = (v: unknown): v is MemHitCount =>
  !!v && typeof v === "object" && Number.isFinite((v as MemHitCount).hits);

/** 批量累加召回计数（fire-and-forget：调用方不 await；写失败仅 console.error，绝不阻断检索/注入主链路） */
export function recordMemoryHits(ids: string[]): void {
  const unique = [...new Set(ids.filter((x) => typeof x === "string" && x))];
  if (!unique.length) return;
  const all = readAll();
  const now = Date.now();
  for (const id of unique) {
    const cur = isHitsCount(all[id]) ? all[id] : undefined;
    all[id] = { hits: (Number(cur?.hits) || 0) + 1, firstSeen: Number(cur?.firstSeen) || now };
  }
  try {
    mkdirSync(WF_ROOT, { recursive: true });
    const tmp = `${MEMORY_HITS_FILE}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
    renameSync(tmp, MEMORY_HITS_FILE); // 同目录 rename：原子替换，读方只见旧或新
  } catch (e: any) {
    console.error(`[memory-hits] 召回计数写入失败（不阻断）：${e?.message ?? e}`);
  }
}

/** 单条读取：无记录/坏数据返回 null（调用方按 0 召回处理） */
export function memoryHitsOf(id: string): MemHitCount | null {
  if (!id) return null;
  const v = (readAll() as HitsMap)[id];
  return isHitsCount(v) ? { hits: Number(v.hits) || 0, firstSeen: Number(v.firstSeen) || 0 } : null;
}

/** 全量读取（重排与列表透出用；文件缺失/坏 JSON → {}，重排退化为纯相似度） */
export const readAllMemoryHits = (): HitsMap => readAll();
