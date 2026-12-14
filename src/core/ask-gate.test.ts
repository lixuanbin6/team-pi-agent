// ask-gate.test.ts — ask_user 工具与 pending 应答表（自 core/agent.ts 拆出的 ask-gate.ts 针对性单测）
// SSE 帧捕获经 core/bus listeners；应答走 pendingAsks 表（/ask 路由同款通路）。90 秒超时分支不测（真实定时器太长）。
import { describe, expect, test, afterAll } from "bun:test";
import { pendingAsks, makeAskId, createAskUserTool, pauseAsksOf } from "./ask-gate";
import { listeners } from "./bus";

const frames: any[] = [];
const listener = (data: string) => { frames.push(JSON.parse(data.slice("data: ".length))); };
listeners.add(listener);
afterAll(() => { listeners.delete(listener); });

describe("makeAskId", () => {
  test("前缀-时间戳-自增序号：同前缀序号递增，不同前缀共享同一计数器", () => {
    const a = makeAskId("ask");
    const b = makeAskId("ask");
    expect(b).not.toBe(a);
    expect(a).toMatch(/^ask-\d+-\d+$/);
    const g1 = makeAskId("askgate");
    const g2 = makeAskId("askgate");
    expect(g1).toMatch(/^askgate-\d+-\d+$/);
    expect(Number(g2.split("-").pop())).toBe(Number(g1.split("-").pop()) + 1);
  });
});

describe("pauseAsksOf", () => {
  test("返回清理条数（计划接口钉死 number）：不存在 key → 0；存在 1 条 → 1", () => {
    expect(pauseAsksOf("no-such-session", "暂停")).toBe(0);
    const timer = setTimeout(() => {}, 60_000);
    pendingAsks.set("ask-pause-1", { key: "s-pause", question: "q", resolve: () => {}, timer });
    expect(pauseAsksOf("s-pause", "暂停")).toBe(1);
    expect(pendingAsks.has("ask-pause-1")).toBe(false);
  });
});


describe("createAskUserTool", () => {
  test("工具形状：name/label/parameters（question 必填，options 可选）", () => {
    const tool = createAskUserTool("TKT-1:developer");
    expect(tool.name).toBe("ask_user");
    expect(tool.label).toBe("询问用户");
    expect((tool.parameters as any).required).toEqual(["question"]);
    expect((tool.parameters as any).properties.options.items).toEqual({ type: "string" });
  });
  test("execute：推 ask new 帧 + 落 pendingAsks；应答后 Promise 落定为「用户回答：…」", async () => {
    const tool = createAskUserTool("TKT-1:developer");
    frames.length = 0;
    const pending = tool.execute("call-1", { question: "方案 A 还是 B？", options: ["A", "B"] }) as Promise<any>;
    await Promise.resolve(); // 让 execute 内同步段先跑完（pendingAsks.set + emit）
    const newFrame = frames.find((f) => f.type === "ask" && f.event === "new");
    expect(newFrame).toBeDefined();
    expect(newFrame.key).toBe("TKT-1:developer");
    expect(newFrame.question).toBe("方案 A 还是 B？");
    expect(newFrame.options).toEqual(["A", "B"]);
    const askId = newFrame.id;
    const entry = pendingAsks.get(askId);
    expect(entry?.key).toBe("TKT-1:developer");
    expect(entry?.question).toBe("方案 A 还是 B？");
    entry!.resolve("B"); // 模拟 POST /ask 的回答路径
    const result = await pending;
    expect(result.content[0].text).toContain("用户回答：B");
    expect(result.isError).toBe(false);
    clearTimeout(entry!.timer); // 不等 90s 真定时器
    pendingAsks.delete(askId);
  });
});
