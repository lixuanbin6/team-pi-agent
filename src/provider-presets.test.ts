// provider-presets.test.ts — F3 供应商：连接测试抽样逻辑 / 结果持久化（纯函数） / 预设表结构
// 纪律：持久化只测 planApplyTestResult 纯函数（saveProviderTestResult 会写真实 models-store.json，单测严禁走——
// 见 planPruneUnconfigured 的教训：夹具数据写穿生产目录）。
import { describe, test, expect } from "bun:test";
import { sampleProviderModels, planApplyTestResult, type ProviderTestResult } from "./core/provider-store";
import { PROVIDER_PRESETS } from "./core/provider-presets";

const ids = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `m${i + 1}` }));

const RESULT: ProviderTestResult = {
  at: "2026-12-10T12:00:00.000Z", total: 3, passed: 2,
  models: [{ id: "m1", ok: true, ms: 120 }, { id: "m2", ok: false, error: "HTTP 429" }, { id: "m3", ok: true, ms: 340 }],
};

describe("sampleProviderModels：抽样最多 3 个（首/中/末）", () => {
  test("空目录回退 [\"custom\"]（保持旧连通性探测行为）", () => {
    expect(sampleProviderModels([])).toEqual(["custom"]);
  });

  test("不足 3 个全测", () => {
    expect(sampleProviderModels(ids(1)).map((x) => x)).toEqual(["m1"]);
    expect(sampleProviderModels(ids(2))).toEqual(["m1", "m2"]);
    expect(sampleProviderModels(ids(3))).toEqual(["m1", "m2", "m3"]);
  });

  test("超过 3 个取首/中/末", () => {
    expect(sampleProviderModels(ids(5))).toEqual(["m1", "m3", "m5"]);
    expect(sampleProviderModels(ids(9))).toEqual(["m1", "m5", "m9"]);
  });

  test("偶数个取中位偏后（中 = floor(len/2)，去重保序）", () => {
    expect(sampleProviderModels(ids(4))).toEqual(["m1", "m3", "m4"]);
    expect(sampleProviderModels(ids(6))).toEqual(["m1", "m4", "m6"]);
  });
});

describe("planApplyTestResult：结果持久化（纯函数）", () => {
  test("写入 lastTest 且不改入参、不丢既有字段", () => {
    const store: Record<string, any> = { zai: { models: [{ id: "glm-5.4" }], checkedAt: 1 } }; // 显式宽类型：字面量推断无 lastTest 键，读旧副本才合法
    const next = planApplyTestResult(store, "zai", RESULT);
    expect(next.zai.lastTest).toEqual(RESULT);
    expect(next.zai.models).toEqual([{ id: "glm-5.4" }]);
    expect(next.zai.checkedAt).toBe(1);
    expect(store.zai.lastTest).toBeUndefined(); // 入参未变
  });

  test("为无条目的供应商创建条目；schemaVersion 等其他键原样保留", () => {
    const store: Record<string, any> = { schemaVersion: 3, other: { models: [] } };
    const next = planApplyTestResult(store, "anthropic", RESULT);
    expect(next.anthropic.lastTest).toEqual(RESULT);
    expect(next.schemaVersion).toBe(3);
    expect(next.other).toBe(store.other); // 浅拷贝：未涉及的条目引用不变
  });

  test("重复保存覆盖旧结果（只留最近一次）", () => {
    const first = planApplyTestResult({}, "zai", { ...RESULT, at: "2026-12-09T00:00:00.000Z" });
    const second = planApplyTestResult(first, "zai", RESULT);
    expect(second.zai.lastTest?.at).toBe("2026-12-10T12:00:00.000Z");
    expect(Object.keys(second)).toEqual(["zai"]);
  });
});

describe("PROVIDER_PRESETS：预设表结构（宁少勿错）", () => {
  test("每条预设：字段齐全、名称合规、baseUrl 是 https 端点、api 合法、模型非空、evidence 指向仓库文件", () => {
    expect(PROVIDER_PRESETS.length).toBeGreaterThan(0);
    const apis = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);
    for (const p of PROVIDER_PRESETS) {
      expect(p.name).toMatch(/^[a-z0-9_-]+$/i);            // 与 saveProviderKey 命名规则一致
      expect(p.baseUrl).toMatch(/^https:\/\/.+/);           // 公开默认端点
      expect(p.baseUrl).not.toMatch(/\/(chat\/completions|messages|responses)$/); // 引擎追加操作路径，预设不含
      expect(apis.has(p.api)).toBe(true);
      expect(Array.isArray(p.models) && p.models.length > 0).toBe(true);
      for (const m of p.models) expect(typeof m).toBe("string");
      expect(p.evidence).toMatch(/\.(ts|md|tsx)/);          // 依据必须指向仓库内文件
    }
    // 无重复供应商
    expect(new Set(PROVIDER_PRESETS.map((p) => p.name)).size).toBe(PROVIDER_PRESETS.length);
  });

  test("zai：端点与常用模型钉死（防手滑改错公开默认值）", () => {
    const zai = PROVIDER_PRESETS.find((p) => p.name === "zai");
    expect(zai?.baseUrl).toBe("https://api.z.ai/api/coding/paas/v4");
    expect(zai?.api).toBe("openai-completions");
    expect(zai?.models).toContain("glm-5.4");
    expect(zai?.evidence).toContain("provider-models");
  });

  test("anthropic：Messages 端点格式（/v1 + anthropic-messages）", () => {
    const ant = PROVIDER_PRESETS.find((p) => p.name === "anthropic");
    expect(ant?.baseUrl).toBe("https://api.anthropic.com/v1");
    expect(ant?.api).toBe("anthropic-messages");
    expect(ant?.models).toContain("claude-haiku-4-5");
  });
});
