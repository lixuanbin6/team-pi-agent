// AuditModal.test.tsx — TEAM-DEPLOY A2：审计面板渲染
// ① 尾读列表新→旧原样渲染（时间/操作者/动作/对象/明细） ② 空态 ③ 请求失败错误可见
// 网络层桩：stub 全局 fetch（拒绝路径由真实 api() 抛出——vi.fn 直接返回 rejected promise 会被
// vitest 5 计为未处理拒绝，见 api.test.tsx 同款选择）。
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { AuditModal } from "./audit";

const entries = [
  { ts: "2026-06-01T09:00:00.000Z", operator: "lixb", action: "advance", object: "HLKCRM-3809", detail: "confirmed→developing" },
  { ts: "2026-06-01T08:30:00.000Z", operator: "xiaowang", action: "login.fail", object: "xiaowang" },
];

beforeEach(() => vi.unstubAllGlobals());
afterEach(() => vi.unstubAllGlobals());

describe("AuditModal（A2 审计尾读）", () => {
  test("请求 /audit?tail=200 并按新→旧渲染表格", async () => {
    const f = vi.fn((_url?: string, _init?: RequestInit) => Promise.resolve(new Response(JSON.stringify({ entries }), { status: 200 })));
    vi.stubGlobal("fetch", f);
    render(<AuditModal onClose={vi.fn()} />);
    await vi.waitFor(() => expect(f.mock.calls[0]?.[0]).toBe("/api/audit?tail=200"));
    await vi.waitFor(() => expect(document.querySelectorAll(".audit-table tbody tr").length).toBe(2));
    const rows = document.querySelectorAll(".audit-table tbody tr");
    expect(rows[0]).toHaveTextContent("lixb");
    expect(rows[0]).toHaveTextContent("advance");
    expect(rows[0]).toHaveTextContent("HLKCRM-3809");
    expect(rows[1]).toHaveTextContent("xiaowang");
    expect(rows[1]).toHaveTextContent("login.fail");
    expect(screen.getByText("confirmed→developing")).toBeInTheDocument();
  });

  test("空列表显示空态", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ entries: [] }), { status: 200 }))));
    render(<AuditModal onClose={vi.fn()} />);
    await vi.waitFor(() => expect(screen.getByText("暂无审计记录")).toBeInTheDocument());
  });

  test("请求失败 → onError 回调可见", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: "内核不可达" }), { status: 500 }))));
    const onError = vi.fn();
    render(<AuditModal onClose={vi.fn()} onError={onError} />);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith("内核不可达"));
  });
});
