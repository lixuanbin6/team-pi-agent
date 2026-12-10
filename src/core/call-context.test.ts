// call-context.test.ts — 云效写操作审计的「调用上下文」桥（PLAN-TEAM-DEPLOY A2 遗留 / BATCH-EXEC 任务 1.2）：
// ALS 沿 await 链传播 + globalThis 桥让内核与 jiti 扩展实例共享同一 store（换回模块私有实例会静默断掉
// 扩展侧身份链——本文件守护此约定）。
import { describe, expect, test } from "bun:test";
import { runWithTicket, currentTicket, sharedOperatorStore, sharedTicketStore } from "./call-context";
import { runWithOperator, currentOperator } from "./auth";

describe("runWithTicket：工单号 ALS 传播", () => {
  test("上下文内 currentTicket() 返回工单号，await 链上仍保持，出上下文为空", async () => {
    expect(currentTicket()).toBe("");
    await runWithTicket("HLKCRM-3809", async () => {
      expect(currentTicket()).toBe("HLKCRM-3809");
      await new Promise((r) => setTimeout(r, 1)); // 模拟扩展工具在 await 链深处读取
      expect(currentTicket()).toBe("HLKCRM-3809");
    });
    expect(currentTicket()).toBe("");
  });

  test("嵌套上下文取最内层；空工单号兜底为空串", async () => {
    await runWithTicket("HLKCRM-1", async () => {
      await runWithTicket("HLKCRM-2", async () => { expect(currentTicket()).toBe("HLKCRM-2"); });
      expect(currentTicket()).toBe("HLKCRM-1");
    });
    await runWithTicket("", async () => { expect(currentTicket()).toBe(""); });
  });
});

describe("globalThis 桥：内核 auth 与扩展共享同一 operator store", () => {
  test("runWithOperator 期间，桥上的 operator store 能读到同一操作者（扩展侧读法）", () => {
    runWithOperator("alice", () => {
      expect(currentOperator()).toBe("alice");
      expect(sharedOperatorStore.getStore()).toBe("alice");
      const bridge = (globalThis as { __piCallContext?: { operator?: { getStore?: () => string | undefined } } }).__piCallContext;
      expect(bridge?.operator?.getStore?.()).toBe("alice"); // 扩展（jiti 独立实例）经 globalThis 读到的值
    });
    expect(currentOperator()).toBe("legacy"); // 出上下文回退，口径不变
  });

  test("桥结构完整且引用稳定：operator/ticket 两个 store 都挂载（store 单例不漂移）", () => {
    const bridge = (globalThis as { __piCallContext?: { operator?: unknown; ticket?: unknown } }).__piCallContext;
    expect(bridge).toBeDefined();
    expect(bridge?.operator).toBe(sharedOperatorStore);
    expect(bridge?.ticket).toBe(sharedTicketStore);
    expect((globalThis as { __piCallContext?: unknown }).__piCallContext).toBe(bridge); // 重复加载复用同一 bridge
  });
});
