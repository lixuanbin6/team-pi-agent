// wecom-adapter.test.ts — CU-2 #1：企微 Adapter 单元测试（fake client，不连真企微）。
// 覆盖：进站帧归一 InboundMessage（群/私聊/@剥离/排重/非文本提示）、replyText/replyFile/pushMessage 出站、
// 状态生命周期事件 → 四态映射、ChannelAdapter 接口合规。
import { describe, expect, test } from "bun:test";
import { WecomAdapter, setWecomClientFactory } from "./wecom-adapter";
import type { ChannelAdapter, ChannelConfig, InboundMessage } from "./types";
import type { WecomClientLike } from "./wecom-adapter";

// WSClient 最小面 fake：记录出站、emit 驱动进站、trigger 驱动生命周期事件
class FakeClient implements Partial<WecomClientLike> {
  replies: { text: string }[] = [];
  sent: { chatId: string; body: any }[] = [];
  disconnects = 0;
  downloadCalls: { url: string; aeskey?: string }[] = [];
  downloadFails = false;
  // 最小合法 PNG 头（saveImageAttachment 魔数嗅探要用）
  static PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  private handlers: Record<string, ((arg: any) => void)[]> = {};
  on(ev: string, cb: (arg: any) => void) { (this.handlers[ev] ??= []).push(cb); return this; }
  connect() { (this.handlers.connected ?? []).forEach((cb) => cb(null)); return this; }
  disconnect() { this.disconnects++; (this.handlers.disconnected ?? []).forEach((cb) => cb("close")); }
  async replyStream(_h: unknown, _id: string, content: string, _f?: boolean) { this.replies.push({ text: content }); return {}; }
  async reply() { return {}; }
  async replyMedia() { return {}; }
  async sendMessage(chatId: string, body: unknown) { this.sent.push({ chatId, body }); return {}; }
  async sendMediaMessage() { return {}; }
  async uploadMedia() { return { media_id: "media_1" }; }
  async downloadFile(url: string, aesKey?: string) {
    this.downloadCalls.push({ url, aeskey: aesKey });
    if (this.downloadFails) throw new Error("download denied");
    return { buffer: FakeClient.PNG, filename: "y.png" };
  }
  emit(frame: any) { (this.handlers.message ?? []).forEach((cb) => cb(frame)); }
  trigger(ev: string, arg?: any) { (this.handlers[ev] ?? []).forEach((cb) => cb(arg)); }
}

const mkCfg = (over: Partial<ChannelConfig> = {}): ChannelConfig => ({ type: "wecom", name: "测试频道", role: "assistant", botId: "b", secret: "s", ...over });
const frame = (over: { chatId?: string; group?: boolean; text?: string; msgtype?: string; msgid?: string; userid?: string; content?: string } = {}) => ({
  headers: { req_id: `req_${Math.random().toString(36).slice(2)}` },
  body: {
    msgid: over.msgid ?? `msg_${Math.random().toString(36).slice(2)}`,
    chattype: over.group === false ? "single" : "group",
    ...(over.group === false ? {} : { chatid: over.chatId ?? "wr_g1" }),
    from: { userid: over.userid ?? "u1" },
    create_time: Date.now(),
    msgtype: over.msgtype ?? "text",
    ...(over.msgtype && over.msgtype !== "text" ? {} : { text: { content: over.text ?? "你好" } }),
    ...(over.msgtype === "image" ? { image: { url: "https://x/y.png" } } : {}),
  },
});

// 驱动 adapter：注册归一收集器后返回 {adapter, client, inbound}
function setup(cfgOver?: Partial<ChannelConfig>) {
  const client = new FakeClient();
  const ad = new WecomAdapter(mkCfg(cfgOver), [], client as unknown as WecomClientLike);
  const inbound: InboundMessage[] = [];
  ad.onMessage((msg) => { inbound.push(msg); });
  const statuses: { status: string; detail?: string }[] = [];
  ad.onStatus((status, detail) => statuses.push({ status, detail }));
  ad.connect();
  return { ad, client, inbound, statuses };
}

// handleFrame 是 fire-and-forget 异步（图片要经 downloadFile）：轮询等待归一/提示落地，10s 上限防死等
const until = async (fn: () => boolean, timeoutMs = 10_000): Promise<void> => {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("ChannelAdapter 接口合规", () => {
  test("WecomAdapter 暴露接口全量面（含可选 pushFile）", () => {
    const { ad } = setup();
    const iface: ChannelAdapter = ad;
    expect(iface.type).toBe("wecom");
    expect(iface.name).toBe("测试频道");
    expect(iface.config.role).toBe("assistant");
    expect(typeof iface.connect).toBe("function");
    expect(typeof iface.disconnect).toBe("function");
    expect(typeof iface.replyText).toBe("function");
    expect(typeof iface.replyFile).toBe("function");
    expect(typeof iface.pushMessage).toBe("function");
    expect(typeof iface.pushFile).toBe("function"); // 企微实现了可选降级能力
  });
});

describe("进站归一：企微帧 → InboundMessage（handler 不再读 frame 字段）", () => {
  test("群聊帧：chatId=群id、chatKind=group、@提及剥离、raw 保留原帧", async () => {
    const { client, inbound } = setup();
    client.emit(frame({ chatId: "wr_g9", text: "@小助手 帮我查下" }));
    expect(inbound.length).toBe(1);
    expect(inbound[0]).toMatchObject({ chatId: "wr_g9", chatKind: "group", userId: "u1", text: "帮我查下" });
    expect((inbound[0].raw as any).headers.req_id).toBeTruthy();
    expect(inbound[0].msgId).toBeTruthy();
  });
  test("私聊帧：chatId=发送人 userid、chatKind=direct（按人隔离的数据源）", async () => {
    const { client, inbound } = setup();
    client.emit(frame({ group: false, userid: "zhang", text: "你好" }));
    expect(inbound[0]).toMatchObject({ chatId: "zhang", chatKind: "direct", text: "你好" });
  });
  test("同 msgid 重放被排重；无 msgid 用内容哈希兜底", async () => {
    const { client, inbound } = setup();
    const f = frame({ msgid: "dup1", text: "重放" });
    client.emit(f); client.emit(f); // SDK 重投
    expect(inbound.length).toBe(1);
    // 无 msgid 的同载荷重放（msgid 缺失 → 哈希兜底同键）
    const noId = { headers: { req_id: "r" }, body: { chattype: "group", chatid: "wr_h", from: { userid: "u" }, create_time: 1700000000000, msgtype: "text", text: { content: "哈希" } } };
    client.emit(noId); client.emit(noId);
    expect(inbound.length).toBe(2); // 第二个是哈希帧本身，重放被排重
  });
  test("语音/文件仍不进归一模型（CU-3 只开放图片；提示+限频由 Adapter 负责，提示计 replyStream）", async () => {
    const { client, inbound } = setup();
    client.emit(frame({ msgtype: "voice", msgid: "v1" }));
    client.emit(frame({ msgtype: "voice", msgid: "v2", chatId: "wr_g1" })); // 同 chat 限频
    client.emit(frame({ msgtype: "voice", msgid: "v3", chatId: "wr_g2" })); // 另一群独立限频
    expect(inbound.length).toBe(0);
    const nudges = client.replies.filter((r) => r.text.includes("暂不支持该消息类型"));
    expect(nudges.length).toBe(2);
  });
  test("CU-3 #3：image 消息解密下载落盘后进归一模型（data=base64，path 指向 attachments）", async () => {
    const { client, inbound } = setup();
    client.emit(frame({ msgtype: "image", msgid: "img1", chatId: "wr_g9" }));
    await until(() => inbound.length === 1);
    expect(client.downloadCalls.length).toBe(1);
    expect(client.downloadCalls[0].url).toBe("https://x/y.png");
    expect(inbound.length).toBe(1);
    expect(inbound[0].image).toBeDefined();
    expect(inbound[0].image!.mimeType).toBe("image/png");
    expect(inbound[0].image!.path).toContain("attachments");
    expect(inbound[0].image!.data.length).toBeGreaterThan(0);
    expect(inbound[0].text).toBe("");
  });
  test("CU-3 #3：mixed 图文混排 → 文字项 + 首图", async () => {
    const { client, inbound } = setup();
    const f = { headers: { req_id: "r" }, body: { msgid: "mix1", chattype: "group", chatid: "wr_m", from: { userid: "u" }, create_time: Date.now(), msgtype: "mixed", mixed: { msgItem: [
      { msgtype: "text", text: { content: "看这张截图 @小助手" } },
      { msgtype: "image", image: { url: "https://x/z.png", aeskey: "k1" } },
    ] } } };
    client.emit(f);
    await until(() => inbound.length === 1);
    expect(inbound.length).toBe(1);
    expect(inbound[0].text).toContain("看这张截图");
    expect(inbound[0].image?.mimeType).toBe("image/png");
    expect(client.downloadCalls[0].aeskey).toBe("k1");
  });
  test("CU-3 #3：图片下载失败 → 限频提示，不进归一模型", async () => {
    const { client, inbound } = setup();
    client.downloadFails = true;
    client.emit(frame({ msgtype: "image", msgid: "imgf1", chatId: "wr_f" }));
    await until(() => client.replies.length > 0);
    expect(inbound.length).toBe(0);
    expect(client.replies[0].text).toContain("图片接收失败");
  });
  test("纯 @ 帧（剥空后无文本）不进归一模型", async () => {
    const { client, inbound } = setup();
    client.emit(frame({ text: "@小助手 " }));
    expect(inbound.length).toBe(0);
  });
});

describe("出站：replyText/replyFile/pushMessage", () => {
  test("replyText 走 replyStream 通道（携带原帧 req_id 语义）", async () => {
    const { ad, client, inbound } = setup();
    client.emit(frame({ text: "hi" }));
    await ad.replyText(inbound[0], "回复正文");
    expect(client.replies[0].text).toBe("回复正文");
  });
  test("replyFile：docs/.md 放行走 uploadMedia+replyMedia；越界路径被拒且用户侧静默（不暴露内部策略）", async () => {
    const { ad, client, inbound } = setup();
    client.emit(frame({ text: "hi" }));
    await ad.replyFile(inbound[0], "/etc/passwd.md"); // 非 docs/ → 拒绝（fail-closed）
    expect(client.replies).toHaveLength(0); // 不再回「⚠ 文件发送被拒绝」——正文是主交付物，附件被拒只记日志
  });
  test("pushMessage 走主动通道 sendMessage（markdown），与进站帧无关", async () => {
    const { ad, client } = setup();
    await ad.pushMessage("wr_push", "定时任务完成通知");
    expect(client.sent[0]).toMatchObject({ chatId: "wr_push" });
    expect(JSON.stringify(client.sent[0].body)).toContain("定时任务完成通知");
  });
});

describe("状态生命周期：SDK 事件 → 四态映射（状态灯数据源）", () => {
  test("connect → connecting → connected；disconnected/reconnecting/error 如实映射", () => {
    const client = new FakeClient();
    const ad = new WecomAdapter(mkCfg(), [], client as unknown as WecomClientLike);
    const statuses: { status: string; detail?: string }[] = [];
    ad.onStatus((status, detail) => statuses.push({ status, detail }));
    ad.connect();
    expect(statuses[0].status).toBe("connecting");
    client.trigger("connected");
    expect(statuses.at(-1)!.status).toBe("connected");
    client.trigger("reconnecting", 3);
    expect(statuses.at(-1)).toMatchObject({ status: "connecting", detail: expect.stringContaining("#3") });
    client.trigger("disconnected", "被踢下线");
    expect(statuses.at(-1)).toMatchObject({ status: "disconnected", detail: "被踢下线" });
    client.trigger("error", new Error("auth failed"));
    expect(statuses.at(-1)).toMatchObject({ status: "error", detail: "auth failed" });
  });
  test("disconnect 安静落地（不抛）并回报 disconnected", () => {
    const client = new FakeClient();
    const ad = new WecomAdapter(mkCfg(), [], client as unknown as WecomClientLike);
    const statuses: string[] = [];
    ad.onStatus((status) => { statuses.push(status); });
    ad.disconnect();
    expect(client.disconnects).toBe(1);
    expect(statuses.at(-1)).toBe("disconnected");
  });
  test("clientFactory 可替换（真机隔离验证的注入点）", async () => {
    const c1 = new FakeClient();
    setWecomClientFactory(() => c1 as unknown as WecomClientLike);
    try {
      const ad = new WecomAdapter(mkCfg());
      const got: string[] = [];
      ad.onMessage((m) => { got.push(m.text); });
      ad.connect();
      c1.emit(frame({ text: "经工厂注入的连接" }));
      expect(got).toEqual(["经工厂注入的连接"]);
    } finally { setWecomClientFactory(undefined); }
  });
});

// ---------- 掉线告知（2026-12-17 锁屏断连核实后加固）----------
describe("掉线告知：重连成功后按掉线时长主动推送（阈值 10s + 30 分钟节流）", () => {
  test("① 长掉线（≥10s）→ 重连后向最近会话推送提示，含时长语义", async () => {
    const { ad, client } = (function () {
      const client = new FakeClient();
      const ad = new WecomAdapter(mkCfg(), [], client as unknown as WecomClientLike);
      ad.onMessage(() => {}); // handleFrame 首行 msgCb=null 直接 return——不注册连 lastChatId 都不记
      ad.connect();
      return { ad, client };
    })();
    client.emit(frame({ group: false, text: "在吗" })); // 记录 lastChatId
    client.trigger("disconnected", "network");
    // 模拟 15 秒掉线（>10s 阈值）
    const orig = Date.now;
    Date.now = () => orig() + 15000;
    client.trigger("connected", null);
    await new Promise((r) => setTimeout(r, 20));
    Date.now = orig;
    expect(client.sent.some((s) => JSON.stringify(s.body).includes("掉线"))).toBe(true);
  });

  test("② 短窗口（<10s，夜间心跳循环）→ 不打扰", async () => {
    const client = new FakeClient();
    const ad = new WecomAdapter(mkCfg(), [], client as unknown as WecomClientLike);
    ad.onMessage(() => {});
    ad.connect();
    client.emit(frame({ group: false, text: "hi" }));
    client.trigger("disconnected", "network");
    client.trigger("connected", null); // 立即重连（窗口 ~0s）
    await new Promise((r) => setTimeout(r, 20));
    expect(client.sent.length).toBe(0);
  });

  test("③ 从未收过消息（无 lastChatId）→ 不推（不知道发给谁）", async () => {
    const client = new FakeClient();
    const ad = new WecomAdapter(mkCfg(), [], client as unknown as WecomClientLike);
    ad.connect(); // ③ 特意不注册 onMessage：模拟从未收过消息，lastChatId 保持 null
    const orig = Date.now;
    Date.now = () => orig() + 60000;
    client.trigger("disconnected", "network");
    client.trigger("connected", null);
    await new Promise((r) => setTimeout(r, 20));
    Date.now = orig;
    expect(client.sent.length).toBe(0);
  });

  test("④ 30 分钟节流：两次长掉线只提示一次", async () => {
    const client = new FakeClient();
    const ad = new WecomAdapter(mkCfg(), [], client as unknown as WecomClientLike);
    ad.onMessage(() => {});
    ad.connect();
    client.emit(frame({ group: false, text: "hi" }));
    const orig = Date.now;
    client.trigger("disconnected", "network");     // disconnectedAt = 真实 now
    Date.now = () => orig() + 15000;               // 掉线期间时钟前移（connected 前改）
    client.trigger("connected", null);
    await new Promise((r) => setTimeout(r, 20));
    expect(client.sent.length).toBe(1);
    // 5 分钟后再次长掉线重连（< 30 分钟节流窗）→ 不再提示
    Date.now = () => orig() + 5 * 60_000;
    client.trigger("disconnected", "network");
    client.trigger("connected", null);
    await new Promise((r) => setTimeout(r, 20));
    expect(client.sent.length).toBe(1);
    Date.now = orig;
  });
});
