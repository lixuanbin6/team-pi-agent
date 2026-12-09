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

// ---- D2：非 chat 模型不进选择器 ----
import { isChatModel, pickerModels } from "./models";
// 生产 models-store.json：41 个模型，type 字段 41 个全部缺失。
// 所以判定只能是「type 明确写着不是 chat 才排除」——写成「只有 chat 才放行」会把 41 个全部滤掉。
test("isChatModel：type 缺失一律算 chat（存量 41 个模型都没有 type）", () => {
  expect(isChatModel({})).toBe(true);
  expect(isChatModel({ type: undefined })).toBe(true);
  expect(isChatModel({ type: "" })).toBe(true);
  expect(isChatModel({ type: "   " })).toBe(true);
  expect(isChatModel({ type: 123 })).toBe(true); // 类型写错也算 chat：宁可多显示，不能让选择器空掉
  expect(isChatModel(null)).toBe(true);
});

test("isChatModel：type 明确不是 chat 才排除", () => {
  expect(isChatModel({ type: "chat" })).toBe(true);
  expect(isChatModel({ type: "Chat" })).toBe(true);
  for (const t of ["embedding", "rerank", "image", "audio", "transcription", "video", "EMBEDDING"]) {
    expect(isChatModel({ type: t })).toBe(false);
  }
});

test("pickerModels：剔除非 chat，保留 chat 与无 type 的", () => {
  const models = [
    { id: "glm-5.4", name: "GLM 5.4", reasoning: true, contextWindow: 200000, maxTokens: 32768 },   // 无 type → 保留（生产形态）
    { id: "text-embedding-v3", type: "embedding" },                                                 // 明确非 chat → 剔除
    { id: "qwen-vl", type: "image" },                                                               // 剔除
    { id: "bare", type: "chat" },                                                                   // name 缺 → 用 id
    null, "junk", {}, { id: "" },                                                                   // 脏数据 → 跳过
  ];
  const out = pickerModels(models, (id) => (id === "glm-5.4" ? ["off", "high"] : ["off"]));
  expect(out).toEqual([
    { id: "glm-5.4", name: "GLM 5.4", reasoning: true, levels: ["off", "high"], contextWindow: 200000, maxTokens: 32768 },
    { id: "bare", name: "bare", reasoning: false, levels: ["off"], contextWindow: undefined, maxTokens: undefined },
  ]);
});

test("pickerModels：不补 maxTokens 默认值（缺失就保持缺失）", () => {
  // pi-agent-core 只在压缩摘要里读 maxTokens，且对缺失按「无上限」处理；在这里补一个数字会显示一个并不生效的值
  const [m] = pickerModels([{ id: "x" }], () => ["off"]);
  expect(m.maxTokens).toBeUndefined();
  expect(m.contextWindow).toBeUndefined();
});

test("pickerModels：models 不是数组（配置写坏）→ 空列表，不抛", () => {
  expect(pickerModels(undefined as unknown as unknown[], () => ["off"])).toEqual([]);
  expect(pickerModels({ id: "x" } as unknown as unknown[], () => ["off"])).toEqual([]);
});

// ---- pickModelFromStore：模型链 fallback 解析（自 core/agent.ts runRole 内联拆出）----
import { pickModelFromStore } from "./models";

const store2 = {
  zai: { models: [{ id: "glm-5.2", thinkingLevelMap: { off: "none", low: null, medium: null, high: "high", xhigh: null, max: "max" } }] },
  vp: { models: [{ id: "other-model" }] },
  vercel: { models: [{ id: "zai/glm-5.3-flash" }] }, // 目录里合法含 / 的模型 id
} as any;

test("pickModelFromStore：裸 id 全局扫描命中", () => {
  expect(pickModelFromStore(store2, ["glm-5.2"], "high")).toEqual({ provider: "zai", id: "glm-5.2", from: "glm-5.2" });
});

test("pickModelFromStore：前缀是已知 provider → 按 provider/模型 语义剥前缀", () => {
  expect(pickModelFromStore(store2, ["zai/glm-5.2"], "high")).toEqual({ provider: "zai", id: "glm-5.2", from: "zai/glm-5.2" });
});

test("pickModelFromStore：前缀不是已知 provider → 裸 id 全局扫描（不再默认拼 zai/zai）", () => {
  expect(pickModelFromStore(store2, ["unknown/glm-5.2"], "high")).toEqual({ provider: "zai", id: "glm-5.2", from: "unknown/glm-5.2" });
});

test("pickModelFromStore：前缀是已知 provider 但其下无此模型 → 裸 id 兜底扫描", () => {
  expect(pickModelFromStore(store2, ["vp/glm-5.2"], "high")).toEqual({ provider: "zai", id: "glm-5.2", from: "vp/glm-5.2" });
});

test("pickModelFromStore：完整串本身是目录里的合法含 / 模型 id（前缀非已知 provider）", () => {
  expect(pickModelFromStore(store2, ["vercel/zai/glm-5.3-flash"], "high")).toEqual({ provider: "vercel", id: "zai/glm-5.3-flash", from: "vercel/zai/glm-5.3-flash" });
});

test("pickModelFromStore：条目自带 :thinking 覆盖 desiredThinking；档位不在映射 → 跳过落到链下一段", () => {
  // glm-5.2 的 low 档映射为 null（不可用）→ 跳过；glm-4.7 无映射 → 全档可用
  const s3 = { ...store2, zai: { models: [...store2.zai.models, { id: "glm-4.7", thinkingLevelMap: {} }] } } as any;
  expect(pickModelFromStore(s3, ["glm-5.2:low", "glm-4.7:low"], "high")).toEqual({ provider: "zai", id: "glm-4.7", from: "glm-4.7:low" });
});

test("pickModelFromStore：链全部不可用 → throw 且文案带链与目录来源", () => {
  expect(() => pickModelFromStore(store2, ["nope-a", "nope-b"], "high")).toThrow(/模型链全部不可用: nope-a → nope-b/);
});
