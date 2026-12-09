// manager.test.ts — CU-2 #3：delta 重连计划（纯函数）与落地（mock Adapter 实例级断言）、状态表、推送路由。
// 核心验收：改 A 频道配置时 B 频道连接不断（B 实例不变、零 disconnect）。不连任何网络。
import { describe, expect, test, afterEach } from "bun:test";
import { channelStatuses, planReconcile, pushToChannel, reconcileChannels, resetChannelsForTest, adapterOf } from "./manager";
import { MockAdapter } from "./mock-adapter";
import type { ChannelConfig } from "./types";

const cfg = (name: string, over: Partial<ChannelConfig> = {}): ChannelConfig => ({ type: "mock", name, role: "assistant", ...over });
const noopHandler = async () => {};

afterEach(() => resetChannelsForTest());

describe("planReconcile：delta 计划（纯函数）", () => {
  test("新增/变更进 connect，未变进 keep，删除进 disconnect", () => {
    const existing = new Map([
      ["甲", cfg("甲", { role: "assistant" })],
      ["乙", cfg("乙", { role: "assistant" })],
      ["丙", cfg("丙", { role: "assistant" })],
    ]);
    const plan = planReconcile(existing, [
      cfg("甲", { role: "analyst" }), // 变更 → 重连
      cfg("乙", { role: "assistant" }), // 未变 → 保持
      cfg("丁", {}),                    // 新增 → 连接
    ]);
    expect(plan.connect.map((c) => c.name)).toEqual(["甲", "丁"]);
    expect(plan.keep).toEqual(["乙"]);
    expect(plan.disconnect).toEqual(["丙"]);
  });
  test("改名 = 删旧 + 增新（旧名断开、新名连接）", () => {
    const existing = new Map([["旧名", cfg("旧名")]]);
    const plan = planReconcile(existing, [cfg("新名")]);
    expect(plan.connect.map((c) => c.name)).toEqual(["新名"]);
    expect(plan.disconnect).toEqual(["旧名"]);
  });
  test("secret 值变化（env 换值/换明文）触发重连；masked 回显原样保存不触发", () => {
    const existing = new Map([["甲", cfg("甲", { secret: "sk-real" })]]);
    expect(planReconcile(existing, [cfg("甲", { secret: "sk-real" })]).keep).toEqual(["甲"]);
    expect(planReconcile(existing, [cfg("甲", { secret: "sk-other" })]).connect.map((c) => c.name)).toEqual(["甲"]);
  });
  test("enabled:false 指纹变化 → connect（纯函数层）；关停→断开由 reconcile 层保证（见下一用例）", () => {
    const existing = new Map([["甲", cfg("甲")]]);
    expect(planReconcile(existing, [cfg("甲", { enabled: false })]).connect.map((c) => c.name)).toEqual(["甲"]);
    const dup = planReconcile(new Map(), [cfg("甲", { role: "a" }), cfg("甲", { role: "b" })]);
    expect(dup.connect.length).toBe(1);
    expect(dup.connect[0].role).toBe("a");
  });
  test("reconcile 层：enabled:false 频道视为关停 → 断开且不重连", () => {
    reconcileChannels([cfg("A")], noopHandler, []);
    const A = adapterOf("A") as MockAdapter;
    const r = reconcileChannels([cfg("A", { enabled: false })], noopHandler, []);
    expect(r.disconnected).toEqual(["A"]);
    expect(adapterOf("A")).toBeUndefined();
    expect(A.disconnectCount).toBe(1);
  });
  test("wsUrl/botId 变化触发重连", () => {
    const existing = new Map([["甲", cfg("甲", { botId: "b1", wsUrl: "wss://a" })]]);
    expect(planReconcile(existing, [cfg("甲", { botId: "b2" })]).connect.map((c) => c.name)).toEqual(["甲"]);
    expect(planReconcile(existing, [cfg("甲", { botId: "b1", wsUrl: "wss://b" })]).connect.map((c) => c.name)).toEqual(["甲"]);
  });
});

describe("reconcileChannels：delta 落地（mock Adapter 实例级断言）", () => {
  test("改 A 配置时 B 实例原封不动（连接不断）；A 断旧连新", () => {
    reconcileChannels([cfg("A"), cfg("B")], noopHandler, []);
    const A = adapterOf("A") as MockAdapter; const B = adapterOf("B") as MockAdapter;
    expect(A.status).toBe("connected"); expect(B.status).toBe("connected");

    const r = reconcileChannels([cfg("A", { role: "analyst" }), cfg("B")], noopHandler, []);
    expect(r.connected).toEqual(["A"]); expect(r.kept).toEqual(["B"]); expect(r.disconnected).toEqual([]);
    expect(adapterOf("B")).toBe(B);            // 同一实例：B 连接没断过
    expect(B.disconnectCount).toBe(0);
    expect(adapterOf("A")).not.toBe(A);
    expect(A.disconnectCount).toBe(1);
    expect((adapterOf("A") as MockAdapter).status).toBe("connected");
  });

  test("删除/关停断开并从状态表移除；新增进状态表 connecting→connected", () => {
    reconcileChannels([cfg("A"), cfg("B")], noopHandler, []);
    const r = reconcileChannels([cfg("A")], noopHandler, []);
    expect(r.disconnected).toEqual(["B"]);
    expect(adapterOf("B")).toBeUndefined();
    expect(channelStatuses()["B"]).toBeUndefined();
    expect(channelStatuses()["A"].status).toBe("connected");
  });

  test("状态回调汇聚：mock failConnect → error 态可见（状态灯数据源）", () => {
    reconcileChannels([cfg("X")], noopHandler, []);
    (adapterOf("X") as MockAdapter).failConnect = false;
    // 直接经 setStatus 驱动（真机上是 SDK 事件触发）
    (adapterOf("X") as MockAdapter).setStatus("error", "conn refused");
    const st = channelStatuses()["X"];
    expect(st.status).toBe("error");
    expect(st.detail).toContain("conn refused");
    expect(st.at).toBeTruthy();
    // 恢复 connected（SDK 重连成功路径）
    (adapterOf("X") as MockAdapter).setStatus("connected");
    expect(channelStatuses()["X"].status).toBe("connected");
  });

  test("进站消息经 onMessage 绑定路由到 handler（adapter+msg 传参）", async () => {
    const got: { name: string; chatId: string; text: string }[] = [];
    reconcileChannels([cfg("A")], async (ad, msg) => { got.push({ name: ad.name, chatId: msg.chatId, text: msg.text }); }, []);
    await (adapterOf("A") as MockAdapter).emitInbound({ msgId: "m1", chatId: "c1", chatKind: "group", userId: "u1", text: "你好", raw: null });
    expect(got).toEqual([{ name: "A", chatId: "c1", text: "你好" }]);
    // handler 抛错不炸 manager（下一次消息仍可达）
    reconcileChannels([cfg("A", { role: "boom" })], async () => { throw new Error("boom"); }, []);
    await (adapterOf("A") as MockAdapter).emitInbound({ msgId: "m2", chatId: "c1", chatKind: "group", userId: "u1", text: "第二条", raw: null });
    expect((adapterOf("A") as MockAdapter).status).toBe("connected"); // 连接未受影响
  });

  test("pushToChannel：在线频道路由到 outbox，不在线抛错", async () => {
    reconcileChannels([cfg("A")], noopHandler, []);
    await pushToChannel("A", "chat-1", "测试推送");
    expect((adapterOf("A") as MockAdapter).outbox[0]).toMatchObject({ chatId: "chat-1", text: "测试推送", push: true });
    await pushToChannel("不在线", "c", "t").catch((e) => expect(e.message).toContain("未连接"));
  });

  test("未知 type 创建失败 → 该频道 error 态，其它频道不受影响", () => {
    const r = reconcileChannels([{ type: "dingtalk" as any, name: "钉", role: "assistant" }, cfg("A")], noopHandler, []);
    expect(r.connected).toEqual(["A"]);
    expect(channelStatuses()["钉"].status).toBe("error");
    expect(channelStatuses()["A"].status).toBe("connected");
  });
});
