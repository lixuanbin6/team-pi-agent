// context-handoff.test.ts — 「上下文压缩交接稿」识别单测（2026-12-18 企微日志机器人事故的防复发）。
// 事故：billion-context 在请求里注入 nudge 让模型压缩历史，模型没调 compress 工具，而是把交接稿当回复写了出来
// （m00001–m00061 …(已消耗) / User said (m00008): … / Open objectives: …），渠道层原样发到了企微。
// 覆盖：事故样本判真；正常回复判假（正文里出现区间/引用但不以区间头开头、或只缺第二证据）；流式前缀判定
// （以区间头开头时继续暂存，其余立刻放行）；回合标记的记/清/读；无回复兜底文案。
import { describe, expect, test } from "bun:test";
import { clearContextHandoff, couldBeContextHandoff, CONTEXT_HANDOFF_NOTICE, hasContextHandoff, isContextHandoffText, noteContextHandoff, replyOrNotice } from "./context-handoff";

// 事故样本（结构照录 2026-12-18 18:06 / 21:04 两次外发的交接稿，内容已脱敏改写）
const INCIDENT = `m00001–m00061 企微消息误判为业务问题(已消耗)
- User said (m00008): "另外一个企微消息为什么一直卡死" — 当时误判为业务系统问题
- 测试环境排查结论(已交付):接口业务报错,非卡死
m00066–m00133 本机 agent 日志排查(已消耗)
- 关键发现:pending 有 5 条未消费排队消息
- Open objectives: 查明队列未消费原因,给根因+恢复建议 (m00194)`;

describe("isContextHandoffText：是不是「上下文压缩交接稿」", () => {
  test("事故样本判真（含模型带的前置换行）", () => {
    expect(isContextHandoffText(INCIDENT)).toBe(true);
    expect(isContextHandoffText(`\n\n${INCIDENT}`)).toBe(true);
  });

  test("正常回复判假", () => {
    expect(isContextHandoffText("## 根因：prodlogbot 会话死锁\n\n1. 会话挂起等应答")).toBe(false);
    expect(isContextHandoffText("验证码是 661840。")).toBe(false);
    // 正文中间出现区间头/消息引用，但不是以区间头开头
    expect(isContextHandoffText("结论：m00001–m00061 这段消息是正常的")).toBe(false);
    expect(isContextHandoffText("User said (m00008) 这条消息是测试环境的查询")).toBe(false);
    // 以区间头开头，但没有 Open objectives、消息引用不足 2 处（缺第二证据 → 不拦）
    expect(isContextHandoffText("m00001–m00061 这段区间对应的是测试环境日志查询，结论是接口配置缺失。")).toBe(false);
  });

  test("空值判假", () => {
    expect(isContextHandoffText("")).toBe(false);
    expect(isContextHandoffText("   \n ")).toBe(false);
    expect(isContextHandoffText(undefined)).toBe(false);
    expect(isContextHandoffText(null)).toBe(false);
  });
});

describe("couldBeContextHandoff：流式前缀是否还可能是交接稿开头", () => {
  test("区间头的任意前缀 → 继续暂存", () => {
    for (const p of ["", "m", "m00", "m00001", "m00001 ", "m00001–", "m00001–m", "m00001–m0006", "m00001–m00061", "m00001–m00061 企微", " \nm00001–m0006"]) {
      expect(couldBeContextHandoff(p)).toBe(true);
    }
  });

  test("普通文本 → 立刻放行", () => {
    for (const p of ["结", "结论", "mysql 报错", "m0000a", "回复:m00001–m00061", "M00001–m00061 x", "⚠ 本轮"]) {
      expect(couldBeContextHandoff(p)).toBe(false);
    }
  });
});

describe("回合标记与无回复兜底文案", () => {
  test("默认无标记：无回复 → 「（无回复）」；有回复 → 原样", () => {
    expect(hasContextHandoff("k-marker-1")).toBe(false);
    expect(replyOrNotice(undefined, "k-marker-1")).toBe("（无回复）");
    expect(replyOrNotice("正常回复", "k-marker-1")).toBe("正常回复");
  });

  test("记了交接稿标记：无回复 → 明确提示；清除后恢复默认", () => {
    noteContextHandoff("k-marker-2");
    expect(hasContextHandoff("k-marker-2")).toBe(true);
    expect(replyOrNotice(undefined, "k-marker-2")).toBe(CONTEXT_HANDOFF_NOTICE);
    expect(replyOrNotice("正常回复", "k-marker-2")).toBe("正常回复"); // 本轮有回复就不提交接稿
    clearContextHandoff("k-marker-2");
    expect(hasContextHandoff("k-marker-2")).toBe(false);
    expect(replyOrNotice(undefined, "k-marker-2")).toBe("（无回复）");
  });

  test("提示文案说清两件事：没生成回复、请重发", () => {
    expect(CONTEXT_HANDOFF_NOTICE).toContain("没有生成回复");
    expect(CONTEXT_HANDOFF_NOTICE).toContain("重发");
  });
});
