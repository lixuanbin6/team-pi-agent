// useDecisionDetail.test.tsx — 批准清单接线 hook 测试（统一决策阶段三·任务 3）
// 覆盖：recordId 拉详情投影 / 无 recordId 不发请求 / approve 发 POST {by, itemIds} /
// 403 后端文案透传 / pi:decision 同 id 重拉（跨 id 不拉）。api/sse/auth 全 mock——hook 是唯一接线点。
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";

const sseHandlers: Array<(ev: any) => void> = [];
const holders: { detail: Record<string, unknown>; approveCalls: Array<{ path: string; body: unknown }> } = {
  detail: { id: "dc-7", state: "pending", approval: null, items: [{ itemId: "it-1", kind: "yunxiao.create", title: "父任务", status: "pending" }] },
  approveCalls: [],
};

vi.mock("../../api", () => ({
  api: vi.fn((path: string, body?: unknown) => {
    if (path.endsWith("/approve")) {
      holders.approveCalls.push({ path, body });
      return Promise.resolve({ approved: true, run: "started" });
    }
    return Promise.resolve(holders.detail);
  }),
  base: "/api",
}));
vi.mock("../../lib/sse", () => ({
  onSSE: vi.fn((h: (ev: any) => void) => {
    sseHandlers.push(h);
    return () => { const i = sseHandlers.indexOf(h); if (i >= 0) sseHandlers.splice(i, 1); };
  }),
  onSseDown: vi.fn(() => () => {}),
}));
vi.mock("../../stores/auth", () => ({
  useAuth: (sel: (s: { operator: string }) => unknown) => sel({ operator: "李工" }),
  authName: () => "李工",
}));

import { useDecisionDetail } from "./useDecisionDetail";
import { api } from "../../api";

describe("useDecisionDetail（批准清单接线）", () => {
  beforeEach(() => { sseHandlers.length = 0; holders.approveCalls.length = 0; });
  afterEach(() => { vi.clearAllMocks(); });

  test("recordId 存在拉详情投影（items/approved/state）；无 recordId 不发请求", async () => {
    const { result } = renderHook(() => useDecisionDetail("dc-7"));
    await waitFor(() => expect(result.current.detail?.items?.length).toBe(1));
    expect(result.current.detail?.state).toBe("pending");
    expect(result.current.detail?.approved).toBe(false);
    const calls = (api as ReturnType<typeof vi.fn>).mock.calls.length;
    const r2 = renderHook(() => useDecisionDetail(undefined));
    await waitFor(() => expect(r2.result.current.detail).toBeNull());
    expect((api as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls);
  });

  test("approve 发 POST {by: 当前登录 operator, itemIds}；成功清空错误并重拉详情", async () => {
    const { result } = renderHook(() => useDecisionDetail("dc-7"));
    await waitFor(() => expect(result.current.detail).not.toBeNull());
    await act(async () => { await result.current.approve(["it-1"]); });
    expect(holders.approveCalls).toEqual([{ path: "/decisions/dc-7/approve", body: { by: "李工", itemIds: ["it-1"] } }]);
    expect(result.current.approveError).toBe("");
  });

  test("approve 403：后端原因文案透传 approveError（不吞错）", async () => {
    const { result } = renderHook(() => useDecisionDetail("dc-7"));
    await waitFor(() => expect(result.current.detail).not.toBeNull()); // 挂载 load 先完成，避免 mockOnce 被 GET 提前消耗
    (api as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      const e = new Error("批准被拒：操作者不在该工作区批准名单、账号已删除，或清单非法（名单默认空=禁止批准）");
      (e as Error & { status?: number }).status = 403;
      return Promise.reject(e);
    });
    await act(async () => { await result.current.approve(["it-1"]); });
    expect(result.current.approveError).toContain("批准被拒：操作者不在该工作区批准名单");
  });

  test("详情拉取失败（404 等）不抛：detail 置 null", async () => {
    (api as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("决策记录不存在或已损坏"));
    const { result } = renderHook(() => useDecisionDetail("dc-404"));
    await waitFor(() => expect(result.current.detail).toBeNull());
  });

  test("pi:decision 同 id 事件重拉详情（approval 变化投影 approved）；跨 id 不重拉", async () => {
    const { result } = renderHook(() => useDecisionDetail("dc-7"));
    await waitFor(() => expect(result.current.detail).not.toBeNull());
    const calls = (api as ReturnType<typeof vi.fn>).mock.calls.length;
    for (const h of [...sseHandlers]) h({ type: "pi:decision", id: "dc-9", state: "executing" }); // 不同 id → 不拉
    expect((api as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls);
    holders.detail = { ...holders.detail, state: "executing", approval: { by: "李工", at: 1, itemIds: ["it-1"], expiresAt: 9 } };
    for (const h of [...sseHandlers]) h({ type: "pi:decision", id: "dc-7", state: "executing" }); // 同 id → 重拉
    await waitFor(() => expect(result.current.detail?.approved).toBe(true));
    expect(result.current.detail?.state).toBe("executing");
  });
});
