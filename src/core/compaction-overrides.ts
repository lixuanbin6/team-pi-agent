// compaction-overrides.ts — 引擎侧压缩预算同步（pi 1.8 compaction.modelOverrides，批次 4 双轨压缩之引擎轨）
//
// 规则：reserveTokens = round(0.2 × contextWindow) → 引擎自动压缩触发点 = 80% 窗口，
// 与 kernel 侧 auto-compact.ts 的 0.8×window 发送前判定重合（双轨合一，见 docs/PLAN-SDK-UPGRADE.md 批次 4）。
// pi 1.8 引擎默认 reserveTokens=16384：对 200k 窗口即 ~92% 才触发，且引擎估算口径 chars/3.5 对 CJK 低估
// （中文实测 ~1 tok/字 vs 估算 ~0.29）——两者叠加会让长中文工单会话直冲上游 400。本模块把触发点拉回 80%。
//
// 键必须与 pi 的 `${model.provider}/${model.id}` 精确对齐：models-store.json 顶层键即 pi 注册的
// provider 名（ModelRuntime/models-store 同源，批次 1 已验证 setModel(provider,id) 走同一键）。
// 所有权边界（对标 Wa-PiAgent compaction-overrides）：
//  - 只增改 compaction.modelOverrides 下「本规则管理的键」（settings.json 的其余键一律不碰）；
//  - 全局 reserveTokens / keepRecentTokens / enabled 不写（保持 pi 默认或用户手写值）；
//  - 模型从目录移除后旧键残留不清理（无法区分用户手写，宁留勿删——pi 按 model 精确匹配，残留键无害）；
//  - settings.json 不存在或坏 JSON → no-op（不为写配置而创建生产文件）；
//  - 任何失败静默返回 changed:false——配置同步不允许影响 kernel 启动/建会话。
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const RESERVE_RATIO = 0.2;

/** models-store.json 形态（loadStore 同款）：顶层键=provider 名，models 带 id/contextWindow */
export type ModelStoreShape = Record<string, { models?: Array<{ id?: string; contextWindow?: number }> } | undefined>;

/** 由模型目录算出期望的 modelOverrides（跳过缺 id / 窗口非正数的条目） */
export function desiredCompactionOverrides(
  store: ModelStoreShape,
): Record<string, { reserveTokens: number }> {
  const out: Record<string, { reserveTokens: number }> = {};
  for (const [provider, entry] of Object.entries(store ?? {})) {
    if (!entry || provider === "schemaVersion") continue;
    for (const m of entry.models ?? []) {
      if (typeof m?.id !== "string" || !m.id) continue;
      if (typeof m?.contextWindow !== "number" || !(m.contextWindow > 0)) continue;
      out[`${provider}/${m.id}`] = { reserveTokens: Math.round(m.contextWindow * RESERVE_RATIO) };
    }
  }
  return out;
}

/**
 * 把期望值同步进 settings.json 的 compaction.modelOverrides（只增改本规则管理的键）。
 * 幂等：值已一致时不写盘。store 缺失/坏 JSON/无有效条目 → 保留现有 overrides 不动（目录可能是异步写中间态）。
 */
export function syncCompactionOverrides(
  settingsFile: string,
  storeFile: string,
): { changed: boolean } {
  let settings: any;
  try {
    if (!existsSync(settingsFile)) return { changed: false };
    settings = JSON.parse(readFileSync(settingsFile, "utf8"));
  } catch {
    return { changed: false };
  }
  if (!settings || typeof settings !== "object") return { changed: false };
  let store: ModelStoreShape;
  try {
    store = existsSync(storeFile) ? JSON.parse(readFileSync(storeFile, "utf8")) : undefined;
  } catch {
    return { changed: false };
  }
  const desired = desiredCompactionOverrides(store);
  if (!Object.keys(desired).length) return { changed: false };
  const compaction = (settings.compaction ??= {});
  if (compaction.enabled === undefined) compaction.enabled = true; // 引擎轨总开关（pi 默认 true，显式落盘免歧义）
  const overrides = (compaction.modelOverrides ??= {});
  let changed = false;
  for (const [key, val] of Object.entries(desired)) {
    if (overrides[key]?.reserveTokens !== val.reserveTokens) {
      overrides[key] = { ...val };
      changed = true;
    }
  }
  if (!changed) return { changed: false };
  try {
    writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + "\n", "utf8");
    return { changed: true };
  } catch {
    return { changed: false };
  }
}
