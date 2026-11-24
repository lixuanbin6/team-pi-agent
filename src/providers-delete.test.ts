import { expect, test } from "bun:test";
import { providerUsages } from "./core/provider-store";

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
