// wecom-inbound.test.ts — CU-1 #2/#4：msgId 排重（LRU+时间窗）、聊天 id 提取、非文本提示限频（纯函数，不连企微）
import { describe, expect, test } from "bun:test";
import { createDeduper, createNudger, inboundChatId, inboundMsgId, inboundThreadId, type InboundBody } from "./wecom-inbound";

describe("inboundThreadId：会话隔离维度（群聊按人分线）", () => {
  test("inboundThreadId：群聊=群id@发送人，私聊=发送人，取不到返回空串", () => {
    expect(inboundThreadId({ chattype: "group", chatid: "g1", from: { userid: "uA" } } as any)).toBe("g1@uA");
    expect(inboundThreadId({ chattype: "single", from: { userid: "uA" } } as any)).toBe("uA");
    expect(inboundThreadId({ chattype: "group", from: { userid: "uA" } } as any)).toBe("");
  });
});

describe("inboundChatId：聊天维度提取（CU-1 #1 的数据源）", () => {
  test("群聊取 chatid（按群隔离）", () => {
    expect(inboundChatId({ chattype: "group", chatid: "wr_groupA", from: { userid: "u1" } })).toBe("wr_groupA");
  });
  test("单聊取 from.userid（按人隔离）", () => {
    expect(inboundChatId({ chattype: "single", from: { userid: "zhang" } })).toBe("zhang");
  });
  test("缺字段返回空串（调用方丢弃）", () => {
    expect(inboundChatId({ chattype: "single" })).toBe("");
    expect(inboundChatId({ chattype: "group" })).toBe("");
    expect(inboundChatId({})).toBe("");
    expect(inboundChatId({ chattype: "group", chatid: "" })).toBe("");
  });
});

describe("inboundMsgId：SDK msgid 优先，缺失时内容哈希兜底", () => {
  test("有 msgid 直接用", () => {
    expect(inboundMsgId({ msgid: "msg_1" } as InboundBody, "c1")).toBe("msg_1");
  });
  test("无 msgid：同载荷稳定；不同 chatId/时间/内容得到不同键", () => {
    const a = { chattype: "single", create_time: 1700000000000, msgtype: "text", text: { content: "你好" } };
    const k1 = inboundMsgId(a, "c1");
    expect(inboundMsgId({ ...a }, "c1")).toBe(k1); // 重投同载荷 → 同键
    expect(inboundMsgId(a, "c2")).not.toBe(k1);    // 不同聊天
    expect(inboundMsgId({ ...a, create_time: 1700000000001 }, "c1")).not.toBe(k1);
    expect(inboundMsgId({ ...a, text: { content: "再见" } }, "c1")).not.toBe(k1);
    expect(k1.startsWith("h:")).toBe(true);
  });
});

describe("createDeduper：LRU 200 条 / 10 分钟窗口", () => {
  test("首次未见、立刻重复 seen；过窗后同 id 视为新消息（注入时钟，不真等 10 分钟）", () => {
    let t = 1_000_000;
    const d = createDeduper({ windowMs: 10 * 60_000, now: () => t });
    expect(d.seen("m1")).toBe(false);
    t += 1000;
    expect(d.seen("m1")).toBe(true); // 窗口内重复
    t += 10 * 60_000 + 2000;
    expect(d.seen("m1")).toBe(false); // 已过窗：视为新消息
  });
  test("容量上限 200：插入第 201 条淘汰最旧；命中刷新 LRU 位次（近期命中的不被挤掉）", () => {
    const t = 0;
    const d = createDeduper({ max: 200, windowMs: 10 * 60_000, now: () => t });
    for (let i = 0; i < 200; i++) d.seen(`m${i}`);
    d.seen("m0"); // 刷新 m0 到最新位次
    for (let i = 200; i < 399; i++) d.seen(`m${i}`); // 再挤 199 条 → m0 还在，m1 被挤
    expect(d.size).toBe(200);
    expect(d.seen("m0")).toBe(true);  // 仍在表内：重复
    expect(d.seen("m1")).toBe(false); // 已被淘汰：视为新消息
    expect(d.size).toBe(200);         // 容量不涨
  });
});

describe("createNudger：同一 chat 短时间只提醒一次（默认 60s）", () => {
  test("首次 true、窗口内 false、过窗 true；不同 chat 互不影响", () => {
    let t = 0;
    const n = createNudger({ windowMs: 60_000, now: () => t });
    expect(n.should("gA")).toBe(true);
    t += 1000; expect(n.should("gA")).toBe(false); // 1s 后再发图：不再轰炸
    t += 1000; expect(n.should("gB")).toBe(true);  // 另一个 chat 不受影响
    t += 61_000; expect(n.should("gA")).toBe(true); // 过窗重新提醒
  });
});

// ---------- CU-3 #3：图片提取（image / mixed 图文混排） ----------
import { extractImage, extractMixedText } from "./wecom-inbound";

describe("extractImage：图片消息提取（CU-3 #3）", () => {
  test("image 消息 → url+aeskey；无 url 返回 null", () => {
    expect(extractImage({ msgtype: "image", image: { url: "https://x/a.png", aeskey: "k" } })).toEqual({ url: "https://x/a.png", aeskey: "k" });
    expect(extractImage({ msgtype: "image", image: { url: "https://x/a.png" } })).toEqual({ url: "https://x/a.png" });
    expect(extractImage({ msgtype: "image" })).toBeNull();
    expect(extractImage({ msgtype: "image", image: {} })).toBeNull();
  });
  test("mixed 图文混排 → 首个图片项；纯文本 mixed 返回 null", () => {
    const mixed = { msgtype: "mixed", mixed: { msgItem: [
      { msgtype: "text", text: { content: "看图" } },
      { msgtype: "image", image: { url: "https://x/b.png", aeskey: "k2" } },
    ] } };
    expect(extractImage(mixed)).toEqual({ url: "https://x/b.png", aeskey: "k2" });
    expect(extractMixedText(mixed)).toBe("看图");
    expect(extractImage({ msgtype: "mixed", mixed: { msgItem: [{ msgtype: "text", text: { content: "纯文字" } }] } })).toBeNull();
    expect(extractImage({ msgtype: "mixed" })).toBeNull();
  });
  test("语音/文件/文本不命中", () => {
    expect(extractImage({ msgtype: "voice", voice: { content: "hi" } })).toBeNull();
    expect(extractImage({ msgtype: "file", file: { url: "https://x/f" } })).toBeNull();
    expect(extractImage({ msgtype: "text", text: { content: "hi" } })).toBeNull();
  });
});
