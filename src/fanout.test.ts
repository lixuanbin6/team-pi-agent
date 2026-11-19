import { expect, test } from "bun:test";
// fanout 校验：只测入口守卫（都在 upsert 之前抛，不写真实 state.json）
// 并发行为已在 concurrency.test.ts 用同构信号量覆盖；LLM 回合在 9802 实测（explorer 只回复 ok/done）
import { fanout } from "./core/fanout";

test("fanout 空items拒绝", async () => {
  await expect(fanout({ items: [] })).rejects.toThrow("items 不能为空");
});

test("fanout prompt必填", async () => {
  await expect(fanout({ items: [{ prompt: "" }] })).rejects.toThrow("prompt 必填");
});

test("fanout 未知角色拒绝", async () => {
  await expect(fanout({ role: "nope", items: [{ prompt: "x" }] })).rejects.toThrow("未知角色");
});

test("fanout 超量拒绝", async () => {
  const items = Array.from({ length: 13 }, (_, i) => ({ prompt: `p${i}` }));
  await expect(fanout({ items })).rejects.toThrow("items 最多");
});

test("fanout 父不能是全局会话", async () => {
  await expect(fanout({ parent: "__global__", items: [{ prompt: "x" }] })).rejects.toThrow("parent 不能是全局");
});
