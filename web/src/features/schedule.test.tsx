// schedule.test.tsx — 设置中心分区页结构对齐：① 无任务 → .set-empty 空状态卡（带新建引导）
// ② 新建表单走 .set-field 上置标签（原只有 placeholder）。网络层桩：mock ../api + ../ui。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Schedule } from "./schedule";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args), base: "/api", authHeaders: () => ({}) }));

const uiConfirmMock = vi.fn();
vi.mock("../ui", () => ({ uiConfirm: (...a: unknown[]) => uiConfirmMock(...a), uiPrompt: vi.fn(), uiPick: vi.fn() }));

beforeEach(() => {
  apiMock.mockReset();
  apiMock.mockImplementation((path: string) => {
    if (path === "/schedule") return Promise.resolve({});
    if (String(path).startsWith("/schedule/history")) return Promise.resolve([]);
    return Promise.resolve({});
  });
  uiConfirmMock.mockReset().mockResolvedValue(false);
});

describe("Schedule：设置中心分区页结构对齐", () => {
  test("无任务 → .set-empty 空状态卡（带新建引导）；新建表单走 .set-field 上置标签", async () => {
    const { container } = render(<Schedule roles={{ ops: { name: "ops", displayName: "运维" } as any }} onError={vi.fn()} />);
    await screen.findByRole("button", { name: "+ 新建任务" });
    const empty = container.querySelector(".set-empty");
    expect(empty).not.toBeNull(); // 空状态卡（原来只有统计 0）
    expect(empty).toHaveTextContent("还没有定时任务");
    expect(empty).toHaveTextContent("新建任务");
    fireEvent.click(screen.getByRole("button", { name: "+ 新建任务" }));
    expect((screen.getByLabelText("任务名") as HTMLInputElement).closest(".set-field")).not.toBeNull();
    expect(screen.getByLabelText(/执行周期/)).toBeInTheDocument(); // 原 placeholder「cron（*/30 * * * *）」→ 上置标签
    expect(screen.getByLabelText(/计划开始/)).toBeInTheDocument();
    expect(screen.getByLabelText(/任务提示词/)).toBeInTheDocument();
    expect((screen.getByLabelText(/任务提示词/) as HTMLTextAreaElement).tagName).toBe("TEXTAREA");
  });
});
