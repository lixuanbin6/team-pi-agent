import { expect, test } from "bun:test";
import { levelsFor, splitModelRef } from "./models";

const store = { zai: { models: [
  { id: "glm-5.2", thinkingLevelMap: { off: "none", low: null, medium: null, high: "high", xhigh: null, max: "max" } },
  { id: "glm-4.7", thinkingLevelMap: {} },
] } } as any;

test("levels keep only non-null mapped, ordered", () => {
  expect(levelsFor(store, "zai", "glm-5.2")).toEqual(["off", "high", "max"]);
  expect(levelsFor(store, "zai", "glm-4.7")).toEqual(["off", "low", "medium", "high", "xhigh", "max"]); // 无映射→全档
});

test("model ref split provider/model", () => {
  expect(splitModelRef("zai/glm-5.2")).toEqual(["zai", "glm-5.2"]);
  expect(splitModelRef("glm-5.2")).toEqual([undefined, "glm-5.2"]);
});
