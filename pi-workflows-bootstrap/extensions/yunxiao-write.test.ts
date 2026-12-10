// yunxiao-write.test.ts — 云效写操作审计（PLAN-TEAM-DEPLOY A2 遗留 / BATCH-EXEC 任务 1.2）：
// operator/工单号经 globalThis 桥沿内核 ALS 传递；审计记录存在且字段与 core/audit.ts 同口径。
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditYunxiaoWrite, callContextOf, extractWorkitemId, yxTicketFrom } from "./yunxiao-write";
import { runWithOperator } from "../../src/core/auth";
import { runWithTicket } from "../../src/core/call-context";

const dir = mkdtempSync(join(tmpdir(), "yunxiao-write-audit-"));
const lastEntry = (): Record<string, string> => {
  const lines = readFileSync(join(dir, "audit.log"), "utf8").trim().split("\n");
  return JSON.parse(lines[lines.length - 1]!) as Record<string, string>;
};

afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe("callContextOf：globalThis 桥读内核上下文", () => {
  test("无桥/空上下文 → legacy 与空工单号（口径同 currentOperator 兜底）", () => {
    expect(callContextOf({})).toEqual({ operator: "legacy", ticketId: "" });
    expect(callContextOf({ __piCallContext: {} })).toEqual({ operator: "legacy", ticketId: "" });
    expect(callContextOf({ __piCallContext: { operator: { getStore: () => undefined } } })).toEqual({ operator: "legacy", ticketId: "" });
  });
  test("有桥 → 取 operator/ticketId", () => {
    expect(callContextOf({ __piCallContext: { operator: { getStore: () => "alice" }, ticket: { getStore: () => "HLKCRM-9" } } }))
      .toEqual({ operator: "alice", ticketId: "HLKCRM-9" });
  });
});

describe("yxTicketFrom / extractWorkitemId：审计字段提取", () => {
  test("从标题/描述提取 HLKCRM 编号（大小写归一），无则空串", () => {
    expect(yxTicketFrom("HLKCRM-3809 登录改造", "正文")).toBe("HLKCRM-3809");
    expect(yxTicketFrom("优化首页", "详见 hlkcrm-12 说明")).toBe("HLKCRM-12");
    expect(yxTicketFrom("无编号")).toBe("");
    expect(yxTicketFrom(undefined, "")).toBe("");
  });
  test("云效返回 JSON 取 id/serialNumber；文本形态截断兜底", () => {
    expect(extractWorkitemId('{"id":"abc123","serialNumber":"HLKCRM-3809"}')).toBe("abc123");
    expect(extractWorkitemId('{"workitem":{"serialNumber":"HLKCRM-7"}}')).toBe("HLKCRM-7");
    expect(extractWorkitemId("创建成功")).toBe("创建成功");
  });
});

describe("auditYunxiaoWrite：写操作后审计记录存在且字段正确", () => {
  test("operator/工单号沿内核 ALS 桥传递（developer 在阶段执行中触发工具调用的完整链路）", () => {
    // 内核写端（kernel 请求上下文 → runRole 包装的 runWithTicket）→ 桥 → 扩展读端
    runWithOperator("zhangsan", () => runWithTicket("HLKCRM-3809", () => {
      auditYunxiaoWrite({ action: "yunxiao.create-child", ticketId: "", objectId: "w-xyz", title: "登录改造子任务", extra: "父工单 p-1" }, dir);
    }));
    const e = lastEntry();
    expect(e.operator).toBe("zhangsan");
    expect(e.object).toBe("HLKCRM-3809"); // create 参数无本地工单号 → 桥上的当前工单兜底
    expect(e.action).toBe("yunxiao.create-child");
    expect(e.detail).toContain("w-xyz");
    expect(e.detail).toContain("登录改造子任务");
    expect(e.detail).toContain("父工单 p-1");
    expect(new Date(e.ts).toString()).not.toBe("Invalid Date");
  });

  test("字段优先级：显式 ticketId > 桥工单号 > 云效对象 id；update 动作与变更字段进 detail", () => {
    runWithOperator("lisi", () => runWithTicket("HLKCRM-1", () => {
      auditYunxiaoWrite({ action: "yunxiao.update", ticketId: "HLKCRM-77", objectId: "w-1", title: "", extra: "更新字段 status" }, dir);
    }));
    const e = lastEntry();
    expect(e.operator).toBe("lisi");
    expect(e.object).toBe("HLKCRM-77");
    expect(e.action).toBe("yunxiao.update");
    expect(e.detail).toContain("更新字段 status");
  });

  test("无请求上下文（定时任务等）：operator=legacy，工单号从标题提取", () => {
    const before = (globalThis as { __piCallContext?: unknown }).__piCallContext;
    (globalThis as { __piCallContext?: unknown }).__piCallContext = undefined;
    try {
      auditYunxiaoWrite({ action: "yunxiao.create", ticketId: yxTicketFrom("HLKCRM-80 看板"), objectId: "w-2", title: "HLKCRM-80 看板" }, dir);
      const e = lastEntry();
      expect(e.operator).toBe("legacy");
      expect(e.object).toBe("HLKCRM-80");
      expect(e.action).toBe("yunxiao.create");
      expect(e.detail).toContain("HLKCRM-80 看板");
    } finally { (globalThis as { __piCallContext?: unknown }).__piCallContext = before; }
  });

  test("object 兜底到云效对象 id；字段截断口径与内核 audit() 一致（operator 64 / object 200 / detail 500）", () => {
    runWithOperator("o".repeat(100), () => runWithTicket("", () => {
      auditYunxiaoWrite({ action: "yunxiao.create", ticketId: "", objectId: "w-3", title: "t".repeat(600) }, dir);
    }));
    const e = lastEntry();
    expect(e.object).toBe("w-3"); // 桥上无工单号 → 云效对象 id 兜底
    expect(e.operator.length).toBe(64);
    expect(e.detail.length).toBeLessThanOrEqual(500);
  });

  test("审计文件与内核 audit.log 同位：wfRoot/audit.log（JSONL 追加）", () => {
    expect(existsSync(join(dir, "audit.log"))).toBe(true);
    const raw = readFileSync(join(dir, "audit.log"), "utf8");
    expect(raw.endsWith("\n")).toBe(true); // JSONL 行完整性
    for (const line of raw.trim().split("\n")) expect(() => JSON.parse(line)).not.toThrow();
  });
});
