// compaction-overrides.test.ts — 引擎轨压缩预算同步单测（批次 4）
// 全部走 tmp 注入，绝不触碰生产 settings.json / models-store.json（planPruneUnconfigured 写穿事故的教训）
import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { desiredCompactionOverrides, syncCompactionOverrides } from "./compaction-overrides";

const TMP = join(import.meta.dir, "..", "..", ".ekko-tmp", `cp-ovr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);

const STORE = {
  schemaVersion: 1,
  zai: { models: [{ id: "glm-4.7", contextWindow: 202752 }, { id: "glm-5.3-flash", contextWindow: 131072 }] },
  deepSeek: { models: [{ id: "deepseek-v4-pro", contextWindow: 128000 }, { id: "no-window" }, { id: "bad-window", contextWindow: 0 }, { id: "neg-window", contextWindow: -5 }] },
  gpt: { models: [{ id: "codex-auto-review" }] }, // contextWindow 缺失（null）→ 跳过
};

describe("desiredCompactionOverrides", () => {
  test("键=provider/modelId，reserveTokens=round(0.2×window)，缺窗口条目跳过", () => {
    const out = desiredCompactionOverrides(STORE as any);
    expect(out["zai/glm-4.7"]).toEqual({ reserveTokens: Math.round(202752 * 0.2) });
    expect(out["zai/glm-5.3-flash"]).toEqual({ reserveTokens: Math.round(131072 * 0.2) });
    expect(out["deepSeek/deepseek-v4-pro"]).toEqual({ reserveTokens: 25600 });
    expect(out["deepSeek/no-window"]).toBeUndefined();
    expect(out["deepSeek/bad-window"]).toBeUndefined();
    expect(out["deepSeek/neg-window"]).toBeUndefined();
    expect(out["gpt/codex-auto-review"]).toBeUndefined();
    expect(Object.keys(out).length).toBe(3);
  });

  test("空/坏目录返回空集（sync 遇到不动现有 overrides）", () => {
    expect(desiredCompactionOverrides(undefined as any)).toEqual({});
    expect(desiredCompactionOverrides({})).toEqual({});
    expect(desiredCompactionOverrides({ schemaVersion: 2 } as any)).toEqual({});
  });
});

describe("syncCompactionOverrides（tmp 注入）", () => {
  test("首次写入：只增 compaction 节，用户其余键原样保留", () => {
    mkdirSync(TMP, { recursive: true });
    const sf = join(TMP, "settings.json");
    writeFileSync(join(TMP, "models-store.json"), JSON.stringify(STORE)); // 目录落盘
    writeFileSync(sf, JSON.stringify({ defaultProvider: "zai", defaultModel: "glm-5.3-flash", userCustom: { a: 1 } }));
    const r = syncCompactionOverrides(sf, join(TMP, "models-store.json"));
    expect(r.changed).toBe(true);
    const s = JSON.parse(readFileSync(sf, "utf8"));
    expect(s.defaultProvider).toBe("zai"); // 用户键不动
    expect(s.userCustom).toEqual({ a: 1 });
    expect(s.compaction.enabled).toBe(true);
    expect(s.compaction.modelOverrides["zai/glm-4.7"].reserveTokens).toBe(Math.round(202752 * 0.2));
    expect(s.compaction.reserveTokens).toBeUndefined(); // 全局预算不写（保持 pi 默认/用户手写）
    expect(s.compaction.keepRecentTokens).toBeUndefined();
  });

  test("幂等：二次同步无写盘（changed:false，mtime 不变）", () => {
    const sf = join(TMP, "settings.json");
    const before = readFileSync(sf, "utf8");
    const r = syncCompactionOverrides(sf, join(TMP, "models-store.json"));
    expect(r.changed).toBe(false);
    expect(readFileSync(sf, "utf8")).toBe(before);
  });

  test("目录更新后同步跟上新值；目录里删掉的模型键宁留勿删", () => {
    const sf = join(TMP, "settings.json");
    writeFileSync(join(TMP, "models-store.json"), JSON.stringify({ zai: { models: [{ id: "glm-4.7", contextWindow: 409600 }] } }));
    expect(syncCompactionOverrides(sf, join(TMP, "models-store.json")).changed).toBe(true);
    const s = JSON.parse(readFileSync(sf, "utf8"));
    expect(s.compaction.modelOverrides["zai/glm-4.7"].reserveTokens).toBe(81920);
    expect(s.compaction.modelOverrides["deepSeek/deepseek-v4-pro"]).toBeDefined(); // 残留键无害，不清理
  });

  test("settings.json 不存在 → no-op 不创建生产文件", () => {
    const sf = join(TMP, "nonexistent.json");
    expect(syncCompactionOverrides(sf, join(TMP, "models-store.json")).changed).toBe(false);
    expect(existsSync(sf)).toBe(false);
  });

  test("settings.json 坏 JSON → no-op", () => {
    const sf = join(TMP, "broken.json");
    writeFileSync(sf, "{not json");
    expect(syncCompactionOverrides(sf, join(TMP, "models-store.json")).changed).toBe(false);
  });

  test("目录坏 JSON → no-op（可能是异步写中间态，保留现有 overrides）", () => {
    const sf = join(TMP, "settings2.json");
    writeFileSync(sf, JSON.stringify({ compaction: { modelOverrides: { "zai/glm-4.7": { reserveTokens: 40550 } } } }));
    writeFileSync(join(TMP, "bad-store.json"), "{broken");
    expect(syncCompactionOverrides(sf, join(TMP, "bad-store.json")).changed).toBe(false);
    expect(JSON.parse(readFileSync(sf, "utf8")).compaction.modelOverrides["zai/glm-4.7"].reserveTokens).toBe(40550);
  });
});

afterAll(() => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
