// operator-usage.ts — TEAM-DEPLOY A3：usage 按操作者聚合（成本各人可见）。
// 数据源：agent 回合结束时的 usage 采样（sampleUsage 已有 model/tokens），按 operator 归档到
// WF_ROOT/usage-{operator}.json（总量 + 按模型 + 近期明细，写入原子替换）。legacy = 单人模式聚合。
import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "./paths";
import { OPERATOR_NAME_RE } from "./auth";

export interface UsageRun { at: string; model?: string; inTok?: number; outTok?: number; ms?: number }
export interface UsageLedger { runs: UsageRun[]; totals: { inTok: number; outTok: number; ms: number }; byModel: Record<string, { inTok: number; outTok: number; runs: number }> }

export const usageFileFor = (operator: string): string => {
  if (!OPERATOR_NAME_RE.test(operator)) throw new Error(`非法 operator 名 ${JSON.stringify(operator)}`);
  return join(WF_ROOT, `usage-${operator}.json`);
};

const emptyLedger = (): UsageLedger => ({ runs: [], totals: { inTok: 0, outTok: 0, ms: 0 }, byModel: {} });

const MAX_RUNS = 500; // 近期明细上限（聚合量不受影响——totals/byModel 独立累计）

export function loadUsageLedger(operator: string): UsageLedger {
  try {
    const f = usageFileFor(operator);
    if (!existsSync(f)) return emptyLedger();
    const raw = JSON.parse(readFileSync(f, "utf8"));
    return {
      runs: Array.isArray(raw.runs) ? raw.runs.slice(0, MAX_RUNS) : [],
      totals: { inTok: Number(raw.totals?.inTok ?? 0), outTok: Number(raw.totals?.outTok ?? 0), ms: Number(raw.totals?.ms ?? 0) },
      byModel: raw.byModel && typeof raw.byModel === "object" ? raw.byModel : {},
    };
  } catch { return emptyLedger(); } // 台账损坏按空降级（不阻塞回合）
}

const putLedger = (operator: string, l: UsageLedger): void => {
  const tmp = `${usageFileFor(operator)}.tmp`;
  writeFileSync(tmp, JSON.stringify(l, null, 1));
  renameSync(tmp, usageFileFor(operator)); // 原子替换（对齐 saveState 模式，防半截 JSON）
};

/** 回合结束记一笔（agent.ts subscribe 在 message_end+usage 采样处调用）。失败静默（旁路不阻断回合）。 */
export function recordOperatorUsage(operator: string, r: { model?: string; inTok?: number; outTok?: number; ms?: number }): void {
  try {
    const l = loadUsageLedger(operator);
    const run: UsageRun = { at: new Date().toISOString(), ...(r.model ? { model: r.model } : {}), ...(r.inTok ? { inTok: r.inTok } : {}), ...(r.outTok ? { outTok: r.outTok } : {}), ...(r.ms ? { ms: r.ms } : {}) };
    l.runs.unshift(run);
    if (l.runs.length > MAX_RUNS) l.runs.length = MAX_RUNS;
    l.totals.inTok += r.inTok ?? 0;
    l.totals.outTok += r.outTok ?? 0;
    l.totals.ms += r.ms ?? 0;
    if (r.model) {
      const b = l.byModel[r.model] ?? { inTok: 0, outTok: 0, runs: 0 };
      b.inTok += r.inTok ?? 0; b.outTok += r.outTok ?? 0; b.runs += 1;
      l.byModel[r.model] = b;
    }
    putLedger(operator, l);
  } catch { /* 台账失败不阻塞回合 */ }
}

/** 汇总视图（GET /providers/usage）：总量 + 按模型 + 近期 20 条 */
export function usageSummary(operator: string): UsageLedger & { recent: UsageRun[] } {
  const l = loadUsageLedger(operator);
  return { ...l, recent: l.runs.slice(0, 20) };
}
