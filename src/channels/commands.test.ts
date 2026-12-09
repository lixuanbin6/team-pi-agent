// commands.test.ts — CU-3 #2：频道斜杠指令（匹配/限频//new 决策/status 文案/未知指令拦截）。
// 纯逻辑单测，不碰会话与网络。
import { describe, expect, test } from "bun:test";
import { matchCommand, createCommandThrottle, HELP_TEXT, planNewLine, statusReply, unknownCommandReply, commandEntersHistory } from "./commands";

describe("matchCommand：进站文本 → 指令", () => {
  test("/new /help /status 精确命中（大小写与尾随空格容忍）", () => {
    expect(matchCommand("/new")).toEqual({ command: "new" });
    expect(matchCommand("  /NEW  ")).toEqual({ command: "new" });
    expect(matchCommand("/help")).toEqual({ command: "help" });
    expect(matchCommand("/status")).toEqual({ command: "status" });
  });
  test("普通消息/空串不命中；未知指令命中 unknown（拦截防烧 token）", () => {
    expect(matchCommand("你好帮我查下日志")).toBeNull();
    expect(matchCommand("")).toBeNull();
    expect(matchCommand("/restart")).toEqual({ command: "unknown", arg: "restart" });
    expect(matchCommand("/restart now")).toEqual({ command: "unknown", arg: "restart" });
    // 无空格尾随的路径/URL（/usr/local/bin）不匹配指令形态 → 原样进模型（宁可放不可拦）
    expect(matchCommand("/usr/local/bin")).toBeNull();
  });
  test("「日志」前缀收编为指令：带查询串/裸前缀都命中 log", () => {
    expect(matchCommand("日志 报错关键字")).toEqual({ command: "log", arg: "报错关键字" });
    expect(matchCommand("日志")).toEqual({ command: "log", arg: "" });
    expect(matchCommand("日志")).not.toBeNull();
  });
  test("非文本消息（图片）文本为空也不误命中", () => {
    expect(matchCommand("")).toBeNull();
  });
});

describe("createCommandThrottle：同 chat 同指令窗口限频（排重限频）", () => {
  test("窗口内首次放行、重复静默；不同 chat/指令互不影响；过窗恢复", () => {
    let t = 0;
    const th = createCommandThrottle({ windowMs: 3000, now: () => t });
    expect(th.should("chatA", "new")).toBe(true);
    expect(th.should("chatA", "new")).toBe(false); // 3s 内连点 /new → 静默忽略
    expect(th.should("chatA", "status")).toBe(true); // 不同指令独立
    expect(th.should("chatB", "new")).toBe(true);   // 不同 chat 独立
    t = 3001;
    expect(th.should("chatA", "new")).toBe(true);   // 过窗放行
  });
});

describe("/new 与 /status 决策（纯函数）", () => {
  test("planNewLine：空闲会话销毁；流式中的会话切线不打断（对齐 POST /conversations/new）", () => {
    expect(planNewLine(false)).toEqual({ newSeq: "increment", disposeSession: true });
    expect(planNewLine(true)).toEqual({ newSeq: "increment", disposeSession: false });
  });
  test("statusReply：无工单引导 /help；有工单报阶段/owner/忙碌/排队", () => {
    const none = statusReply({ channelName: "测试", roleName: "assistant", busy: false, queued: 0 });
    expect(none).toContain("尚未关联工单");
    expect(none).toContain("/help");
    const withT = statusReply({ channelName: "测试", ticket: { id: "HLKCRM-3809", stage: "developing", alias: "需求组A", owner: "lixb" }, roleName: "developer", busy: true, queued: 2 });
    expect(withT).toContain("HLKCRM-3809");
    expect(withT).toContain("developing");
    expect(withT).toContain("owner：lixb");
    expect(withT).toContain("处理中");
    expect(withT).toContain("排队 2 条");
  });
});

describe("指令清单与提示文案", () => {
  test("HELP_TEXT 覆盖全部指令；unknown 提示含指令名；help/status/new 不进历史、log 照旧进", () => {
    expect(HELP_TEXT).toContain("/new");
    expect(HELP_TEXT).toContain("/status");
    expect(HELP_TEXT).toContain("/help");
    expect(HELP_TEXT).toContain("日志");
    expect(unknownCommandReply("restart")).toContain("/restart");
    expect(commandEntersHistory("new")).toBe(false);
    expect(commandEntersHistory("help")).toBe(false);
    expect(commandEntersHistory("status")).toBe(false);
    expect(commandEntersHistory("log")).toBe(true);
  });
});
