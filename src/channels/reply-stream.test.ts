// reply-stream.test.ts — CU-3 #1：流式节流判定（纯函数，注入时钟）与流式会话编排（订阅累积/节流发送/终态收尾）。
// 不连真企微：句柄用 fake 记录 update/finish 调用。
import { describe, expect, test } from "bun:test";
import { createStreamThrottle, startReplyStream, passiveWindowExpired, STREAM_THROTTLE_MS, PASSIVE_WINDOW_MS } from "./reply-stream";

describe("createStreamThrottle：节流判定（500ms 窗，注入时钟）", () => {
  test("首帧立即放行；窗口内不再放行；过窗且有新内容才放行", () => {
    let t = 1000;
    const th = createStreamThrottle({ throttleMs: 500, now: () => t });
    expect(th.shouldFlush(10)).toBe(true); // 首帧：lastFlushAt=0 → 立即
    th.markFlushed(10);
    t = 1200;
    expect(th.shouldFlush(30)).toBe(false); // 窗口内（200ms < 500ms）有新内容也不发
    t = 1550;
    expect(th.shouldFlush(30)).toBe(true); // 过窗（550ms）
    th.markFlushed(30);
    expect(th.shouldFlush(30)).toBe(false); // 无新内容不发
    expect(th.sentLength).toBe(30);
  });
  test("默认节流 500ms（对齐 WaPi STREAM_THROTTLE_MS）", () => {
    expect(STREAM_THROTTLE_MS).toBe(500);
    expect(PASSIVE_WINDOW_MS).toBeGreaterThan(0);
  });
});

describe("startReplyStream：订阅累积 + 节流发送 + stop 收尾", () => {
  test("delta 事件累积，节流循环发累积全文，stop 用终态全文 finish", async () => {
    const updates: string[] = [];
    const state: { finished: string | null } = { finished: null }; // 装箱：闭包内赋值，避免 TS CFA 收窄成 null
    const handle = {
      update: async (full: string) => { updates.push(full); },
      finish: async (finalText: string) => { state.finished = finalText; return { via: "passive" as const }; },
    };
    const adapter = { replyStreamStart: () => handle } as any;
    const subscribers: ((e: any) => void)[] = [];
    const session = { subscribe: (cb: (e: any) => void) => { subscribers.push(cb); } };
    const rs = startReplyStream(adapter, { msgId: "m", chatId: "c", chatKind: "direct", userId: "u", text: "", raw: null }, session);
    expect(rs).not.toBeNull();
    // 注入三段 delta（异步到达，模拟流式）
    subscribers[0]({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "第一段" } });
    subscribers[0]({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "第二段" } });
    // 等节流循环至少跑一轮（STREAM_THROTTLE_MS=500ms——直接等真实时钟）
    await new Promise((r) => setTimeout(r, 650));
    expect(updates.length).toBeGreaterThanOrEqual(1);
    expect(updates.at(-1)).toContain("第一段");
    expect(updates.at(-1)).toContain("第二段");
    const via = await rs!.stop("最终全文");
    expect(via.via).toBe("passive");
    expect(state.finished).toBe("最终全文"); // stop 的终态全文优先于增量累积（lastReplyOf 更权威）
  }, 10_000);

  test("渠道无 replyStreamStart 或返回 null → 降级（返回 null，走整段回复）", () => {
    expect(startReplyStream({} as any, {} as any, { subscribe: () => {} })).toBeNull();
    expect(startReplyStream({ replyStreamStart: () => null } as any, {} as any, { subscribe: () => {} })).toBeNull();
  });

  test("finish 抛错 → via=failed（不向调用方抛异常）", async () => {
    const handle = { update: async () => {}, finish: async () => { throw new Error("push also failed"); } };
    const rs = startReplyStream({ replyStreamStart: () => handle } as any, {} as any, { subscribe: () => {} });
    const via = await rs!.stop("x");
    expect(via.via).toBe("failed");
    expect(via.error).toContain("push also failed");
  });
});

describe("passiveWindowExpired：被动时效窗判定", () => {
  test("窗内 false，超窗 true", () => {
    expect(passiveWindowExpired(0, PASSIVE_WINDOW_MS - 1)).toBe(false);
    expect(passiveWindowExpired(0, PASSIVE_WINDOW_MS + 1)).toBe(true);
  });
});

describe("CU-3 #4：超上限回复分片（流式终态 stop + 后续片补发）", () => {
  const mkMsg = () => ({ msgId: "m", chatId: "c1", chatKind: "direct" as const, userId: "u", text: "", raw: null });

  test("5000 字中文：finish 只发首片（≤4000 字节），后续片经被动通道按序补发，拼接 = 原文", async () => {
    const { MockAdapter } = await import("./mock-adapter");
    const adapter = new MockAdapter({ type: "mock", name: "t", role: "r" });
    const rs = startReplyStream(adapter, mkMsg(), { subscribe: () => {} });
    expect(rs).not.toBeNull();
    const text = "汉".repeat(5000); // 15000 字节 → 4 片
    const via = await rs!.stop(text);
    expect(via.via).toBe("passive");
    const finishFrames = adapter.streamFrames.filter((f) => f.finish);
    expect(finishFrames).toHaveLength(1); // 终态只收尾一次（不重复发送同一段）
    expect(Buffer.byteLength(finishFrames[0].text, "utf8")).toBeLessThanOrEqual(4000);
    expect(adapter.outbox.length).toBe(3); // 剩余 3 片按序补发
    expect(finishFrames[0].text + adapter.outbox.map((o) => o.text).join("")).toBe(text);
  });

  test("补发片被动失败 → 落主动；主动首试失败 → 退避后主动重试一次成功（不记丢失）", async () => {
    const pushed: string[] = [];
    let replyCalls = 0;
    let pushCalls = 0;
    const handle = { update: async () => {}, finish: async () => ({ via: "passive" as const }) };
    const adapter = {
      replyStreamStart: () => handle,
      replyText: async () => { replyCalls++; throw new Error("passive dead"); },
      pushMessage: async (_c: string, t: string) => { if (pushCalls++ === 0) throw new Error("push fail once"); pushed.push(t); },
    } as any;
    const rs = startReplyStream(adapter, mkMsg(), { subscribe: () => {} }, { sleep: async () => {} }); // 注入零等待时间源
    const text = "a".repeat(9000); // 3 片
    const via = await rs!.stop(text);
    expect(via.via).toBe("passive");
    expect(via.partial).toBeUndefined(); // 重试成功 → 无丢失片、无 partial
    expect(replyCalls).toBe(2); // 两片都先试被动
    expect(pushed.length).toBe(2); // 第 2 片 push 首试失败 → 主动重试一次成功；第 3 片首试即成
    expect(pushed.join("")).toBe("a".repeat(4000) + "a".repeat(1000));
  });

  test("任务 2.7：双灭片重试一次仍失败 → 记「第 i/n 片丢失」+ partial 信息正确，via 保持 finish 原值", async () => {
    let pushCalls = 0;
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (m: any) => errs.push(String(m));
    const handle = { update: async () => {}, finish: async () => ({ via: "passive" as const }) };
    const adapter = {
      replyStreamStart: () => handle,
      replyText: async () => { throw new Error("passive dead"); },
      pushMessage: async () => { pushCalls++; throw new Error("push dead"); },
    } as any;
    const sleeps: number[] = [];
    const rs = startReplyStream(adapter, mkMsg(), { subscribe: () => {} }, { sleep: async (ms) => { sleeps.push(ms); } });
    const text = "a".repeat(9000); // 3 片：首片 finish，第 2/3 片双灭
    try {
      const via = await rs!.stop(text);
      expect(via.via).toBe("passive"); // 首片已发：绝不升级为 failed
      expect(via.partial).toEqual({ firstChunkSent: true, lostChunks: [2, 3], total: 3 });
    } finally { console.error = origErr; }
    expect(pushCalls).toBe(4); // 每张双灭片：首试 + 主动重试各一次
    expect(sleeps).toEqual([300, 300]); // 每张双灭片退避一次（默认 300ms，时间源可注入）
    expect(errs.some((m) => m.includes("第 2/3 片丢失"))).toBe(true);
    expect(errs.some((m) => m.includes("第 3/3 片丢失"))).toBe(true);
  });

  test("任务 2.7：首片成功 + 后续片全灭 → via 非 failed（守护：调用方不触发 replyChunks 全量重发）", async () => {
    const handle = { update: async () => {}, finish: async () => ({ via: "passive" as const }) };
    const adapter = {
      replyStreamStart: () => handle,
      replyText: async () => { throw new Error("passive dead"); },
      pushMessage: async () => { throw new Error("push dead"); },
    } as any;
    const rs = startReplyStream(adapter, mkMsg(), { subscribe: () => {} }, { sleep: async () => {} });
    const via = await rs!.stop("a".repeat(5000)); // 2 片
    let fullResend = 0; // 模拟 handler（core/channels）：via=failed 才走全量兑底
    if (via.via === "failed") fullResend++;
    expect(fullResend).toBe(0); // 守护现有语义：补发全灭不触发全量重发（否则与已送达首片重复）
    expect(via.via).toBe("passive");
    expect(via.partial!.firstChunkSent).toBe(true);
    expect(via.partial!.lostChunks).toEqual([2]);
    expect(via.partial!.total).toBe(2);
  });

  test("finish 失败 → 后续片一律不补发（避免与调用方全量兑底重复发送）", async () => {
    const pushed: string[] = [];
    const replied: string[] = [];
    const handle = {
      update: async () => {},
      finish: async () => { throw new Error("all dead"); },
    };
    const adapter = {
      replyStreamStart: () => handle,
      replyText: async (_m: unknown, t: string) => { replied.push(t); },
      pushMessage: async (_c: string, t: string) => { pushed.push(t); },
    } as any;
    const rs = startReplyStream(adapter, mkMsg(), { subscribe: () => {} });
    const via = await rs!.stop("a".repeat(9000));
    expect(via.via).toBe("failed");
    expect(via.error).toContain("all dead");
    expect(via.partial).toBeUndefined(); // 首片未发：不带 partial（failed 语义交由调用方全量兑底）
    expect(replied).toHaveLength(0);
    expect(pushed).toHaveLength(0);
  });
});

describe("上下文压缩交接稿不进预览（2026-12-18 企微日志机器人事故）", () => {
  // 模型把 billion-context 的压缩交接稿当回复写出来；修复前流式预览与终态累积全文都带着它
  const HANDOFF = 'm00001–m00061 企微消息误判(已消耗)\n- User said (m00008): "另一个会话卡死"\n- Open objectives: 查明原因 (m00194)';
  const wait = () => new Promise((r) => setTimeout(r, 650)); // 等节流循环至少跑一轮（STREAM_THROTTLE_MS=500ms）
  function mk() {
    const updates: string[] = [];
    const state: { finished: string | null } = { finished: null };
    const handle = {
      update: async (t: string) => { updates.push(t); },
      finish: async (t: string) => { state.finished = t; return { via: "passive" as const }; },
    };
    const subs: ((e: any) => void)[] = [];
    const rs = startReplyStream({ replyStreamStart: () => handle } as any, { msgId: "m", chatId: "c1", chatKind: "direct", userId: "u", text: "", raw: null }, { subscribe: (cb: (e: any) => void) => { subs.push(cb); } });
    return { updates, state, emit: (e: any) => subs[0](e), rs };
  }
  const delta = (text: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  const start = () => ({ type: "message_start", message: { role: "assistant" } });
  const end = (text: string) => ({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });

  test("整条是交接稿：增量不进预览，message_end 判定后丢弃；finish 用终态全文", async () => {
    const { updates, state, emit, rs } = mk();
    emit(start());
    emit(delta("m00001–m00061 企微消息误判(已消耗)\n"));
    await wait();
    expect(updates).toEqual([]); // 区间头开头：先暂存，不外发
    emit(delta('- User said (m00008): "另一个会话卡死"\n- Open objectives: 查明原因 (m00194)'));
    emit(end(HANDOFF));
    await wait();
    expect(updates).toEqual([]); // 判定为交接稿：整条丢弃
    const via = await rs!.stop("⚠ 本轮没有生成回复");
    expect(via.via).toBe("passive");
    expect(state.finished).toBe("⚠ 本轮没有生成回复");
  }, 10_000);

  test("正常进度 + 交接稿：进度照常预览；终态为空时回落到累积全文，也不带交接稿", async () => {
    const { updates, state, emit, rs } = mk();
    emit(start());
    emit(delta("我先查一下队列文件"));
    await wait();
    expect(updates.at(-1)).toBe("我先查一下队列文件"); // 普通文本立即放行
    emit(end("我先查一下队列文件"));
    emit(start());
    emit(delta(HANDOFF));
    emit(end(HANDOFF));
    await wait();
    await rs!.stop(""); // 本轮没有面向用户的回复
    expect(state.finished).toBe("我先查一下队列文件");
    expect(updates.join("|")).not.toContain("Open objectives");
  }, 10_000);

  test("以区间头开头但不是交接稿：暂存到 message_end，确认后照常进预览（不误伤）", async () => {
    const { updates, emit, rs } = mk();
    const text = "m00001–m00061 这段是正常的排查记录，结论是配置缺失";
    emit(start());
    emit(delta(text));
    await wait();
    expect(updates).toEqual([]); // 还不能判定：先暂存
    emit(end(text));
    await wait();
    expect(updates.at(-1)).toContain(text);
    await rs!.stop(text);
  }, 10_000);
});
