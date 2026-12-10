import { expect, test, afterAll } from "bun:test";
// fanout 校验：只测入口守卫（都在 upsert 之前抛，不写真实 state.json）
// 并发行为已在 concurrency.test.ts 用同构信号量覆盖；LLM 回合在 9802 实测（explorer 只回复 ok/done）
import { fanout } from "./core/fanout";
import { loadState, saveState } from "./core/tickets";

const GROUP = `FAN-SIDE-${Date.now()}`; // 批次 3 任务 3.2：所属端/消费端结构化字段（state 走 preload 临时 WF_ROOT，不碰生产）
const made: string[] = [GROUP];

afterAll(() => {
  // 只摘本组自建的键，不整文件删（state.json 同进程共享）
  try {
    const s = loadState();
    for (const id of made) delete s.tickets[id];
    saveState(s);
  } catch {}
});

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

test("fanout 子任务带所属端/消费端结构化字段（批次 3 任务 3.2）：逐票 project 覆盖 + consumers 归一落盘", async () => {
  const ids = [`${GROUP}-A`, `${GROUP}-B`];
  await fanout({
    parent: GROUP, project: "hlk-be",
    items: [
      { prompt: "p1", id: ids[0], project: "hlk-touch", consumers: ["Mini-Program", "mini-program"] },
      { prompt: "p2", id: ids[1], consumers: "touch" },
    ],
  });
  made.push(GROUP, ...ids);
  const s = loadState();
  expect(s.tickets[ids[0]].project).toBe("hlk-touch"); // 所属端逐票覆盖 opts.project
  expect(s.tickets[ids[0]].consumers).toEqual(["mini-program"]); // 归一：小写去重
  expect(s.tickets[ids[1]].project).toBe("hlk-be"); // 无 project 字段 → 沿用 opts.project（旧 items 行为不变）
  expect(s.tickets[ids[1]].consumers).toEqual(["touch"]); // 逗号分隔串也收
  expect(s.tickets[GROUP].related).toEqual(expect.arrayContaining(ids)); // 关联逻辑不受影响
});

test("fanout 子任务无结构化字段时不落 consumers（向后兼容）", async () => {
  const id = `${GROUP}-C`;
  await fanout({ parent: GROUP, project: "hlk-be", items: [{ prompt: "p3", id }] });
  made.push(id);
  const t = loadState().tickets[id]!;
  expect(t.project).toBe("hlk-be");
  expect(t.consumers).toBeUndefined();
  expect(t.fanRole).toBe("explorer");
});
