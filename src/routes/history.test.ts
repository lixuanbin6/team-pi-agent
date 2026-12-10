// history.test.ts — GET /context 的 cachePercent（BATCH-EXEC 2026-12-10 任务 1.3 缓存率胶囊数据源）
// 内核口径：会话累计 cachePercent = cacheRead / (input + cacheRead) × 100，
// 数据源 AgentSession.getSessionStats().tokens（聚合全部条目 usage，pi-ai Usage{input,cacheRead,cacheWrite}）。
// deps 注入假 session，不启真引擎；cacheWrite 是写入侧缓存 token，不计入分母。
import { describe, expect, test } from "bun:test";
import { historyRoutes } from "./history";

const fakeSession = (usage: any, statsTokens: any) =>
  ({ getContextUsage: () => usage, getSessionStats: () => ({ tokens: statsTokens }) } as any);

async function ctxOf(session: any): Promise<any> {
  const routes = historyRoutes({
    sessions: session ? new Map([["t1:dev", session]]) : new Map(),
    busyList: () => [],
    pendingQueue: () => [],
    isQueuePaused: () => false,
    currentWorkspace: () => "",
  });
  const res = await routes["GET /context"](new Request("http://x/context?id=t1&role=dev"));
  return res.json();
}

describe("GET /context cachePercent（任务 1.3）", () => {
  test("会话累计口径：cachePercent = cacheRead/(input+cacheRead)×100", async () => {
    const u = await ctxOf(
      fakeSession({ tokens: 12000, contextWindow: 128000, percent: 9.4 }, { input: 1000, output: 500, cacheRead: 9000, cacheWrite: 200, total: 10700 }),
    );
    expect(u.cachePercent).toBeCloseTo(90, 5); // 9000/(1000+9000)
    expect(u.tokens).toBe(12000);
    expect(u.contextWindow).toBe(128000);
  });

  test("分母 0（会话无任何 LLM usage）→ cachePercent null，前端据此隐藏胶囊", async () => {
    const u = await ctxOf(
      fakeSession({ tokens: null, contextWindow: 128000, percent: null }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }),
    );
    expect(u.cachePercent).toBeNull();
  });

  test("cacheWrite 不计入分母：只有写入无命中 → 0%（<90% 转 danger 的边界）", async () => {
    const u = await ctxOf(
      fakeSession({ tokens: 2000, contextWindow: 128000, percent: 1.6 }, { input: 1000, output: 500, cacheRead: 0, cacheWrite: 500, total: 2000 }),
    );
    expect(u.cachePercent).toBe(0);
  });
});
