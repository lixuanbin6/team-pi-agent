import { expect, test } from "bun:test";
import { planPruneUnconfigured, providerUsages } from "./core/provider-store";

// 供应商删除前的引用检查：纯函数，fixtures 注入（不碰真源文件）
const catalog = {
  zai: { models: [{ id: "glm-5.2" }, { id: "glm-5.4" }] },
  "zai-vision": { models: [{ id: "glm-5.3-flash" }] },
  junk: { models: [{ id: "junk-prod" }] },
};

test("providerUsages：角色模型链前缀引用被拦", () => {
  const usages = providerUsages("zai-vision", {
    roles: { developer: { model: "zai-vision/glm-5.3:high" } },
    settings: {},
    catalog,
  });
  expect(usages).toEqual([{ where: "角色", detail: "developer → zai-vision/glm-5.3:high" }]);
});

test("providerUsages：无前缀但仅该供应商提供的模型 id 被拦", () => {
  const usages = providerUsages("zai", {
    roles: { developer: { model: "glm-5.2:high" } },
    settings: { defaultProvider: "zai", defaultModel: "glm-5.2" },
    catalog,
  });
  // glm-5.2 只有 zai 提供 → 角色与内核默认都拦
  expect(usages.some((u) => u.where === "角色" && u.detail.includes("glm-5.2"))).toBe(true);
  expect(usages.some((u) => u.where === "内核默认" && u.detail.includes("defaultProvider=zai"))).toBe(true);
  expect(usages.some((u) => u.where === "内核默认" && u.detail.includes("defaultModel=glm-5.2"))).toBe(true);
});

test("providerUsages：无前缀但别家也提供 → 不拦", () => {
  const cat = { ...catalog, gpt: { models: [{ id: "glm-5.2" }] } };
  const usages = providerUsages("zai", { roles: { developer: { model: "glm-5.2:high" } }, settings: {}, catalog: cat });
  expect(usages).toEqual([]);
});

test("providerUsages：逗号 fallback 链里任一段命中即拦", () => {
  const usages = providerUsages("junk", {
    roles: { dev: { model: "glm-5.2:high,junk-prod:high" } },
    settings: {},
    catalog,
  });
  expect(usages).toHaveLength(1);
  expect(usages[0].detail).toContain("junk-prod");
});

test("providerUsages：无引用返回空", () => {
  expect(providerUsages("junk", { roles: { dev: { model: "glm-5.2:high" } }, settings: {}, catalog })).toEqual([]);
});

// ---------- planPruneUnconfigured：纯函数只改传入对象，永不落盘 ----------
// 回归背景：旧 pruneUnconfiguredProviders(store 注入) 在单测里把夹具写穿生产 models-store.json，
// 生产目录一度只剩夹具模型，zai/glm-5.4 模型链解析失败、前端模型选择乱跳。纯函数/IO 分离根治。
const fixtures = () => ({
  auth: { zai: { key: "k1" }, deepSeek: { key: "k2" } } as Record<string, { key?: string } | undefined>,
  store: {
    schemaVersion: 1,
    zai: { models: [{ id: "glm-5.2" }] },
    deepSeek: { models: [{ id: "deepseek-chat" }] },        // 有密钥（在 auth）→ 保留
    gpt: { models: [{ id: "gpt-5.2" }] },                    // 有自定义配置节 → 保留（新建中间态）
    anthropic: { models: [{ id: "claude-x" }] },             // 无密钥非自定义 → 摘
    openai: { models: [{ id: "gpt-o" }] },                   // 无密钥非自定义 → 摘
    orphan: { models: [{ id: "glm-5.2" }] },                 // 无密钥、别家也提供同 id → 摘
  } as any,
  custom: { gpt: { baseUrl: "https://x" } } as Record<string, unknown>,
  roles: { developer: { model: "zai/glm-5.2:high" } },
  settings: { defaultProvider: "zai", defaultModel: "glm-5.2" },
});

test("prune 纯函数：只摘无密钥且非自定义，auth/自定义/被引用全保留", () => {
  const f = fixtures();
  const r = planPruneUnconfigured(f);
  expect(r.pruned.sort()).toEqual(["anthropic", "openai", "orphan"].sort());
  expect(r.skipped).toEqual([]);
  const left = Object.keys(f.store).filter((k) => k !== "schemaVersion").sort();
  expect(left).toEqual(["deepSeek", "gpt", "zai"]);
});

test("prune 纯函数：被角色独占引用的目录条目跳过并上报原因", () => {
  const f = fixtures();
  f.roles = { developer: { model: "solo-model:high" } };
  f.store.solo = { models: [{ id: "solo-model" }] }; // 仅 solo 提供 → 删掉会破坏角色
  const r = planPruneUnconfigured(f);
  expect(r.pruned).not.toContain("solo");
  expect(r.skipped).toHaveLength(1);
  expect(r.skipped[0].name).toBe("solo");
  expect(r.skipped[0].reason).toContain("角色");
  expect(f.store.solo).toBeDefined();
});

test("prune 纯函数：schemaVersion 不参与；全保留时 store 原样", () => {
  const f = fixtures();
  f.store = { schemaVersion: 1, zai: { models: [{ id: "glm-5.2" }] } } as any;
  const r = planPruneUnconfigured(f);
  expect(r.pruned).toEqual([]);
  expect(r.skipped).toEqual([]);
  expect(Object.keys(f.store)).toEqual(["schemaVersion", "zai"]);
});
