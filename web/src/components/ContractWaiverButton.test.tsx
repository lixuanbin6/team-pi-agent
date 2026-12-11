// ContractWaiverButton.test.tsx — P3.1 契约硬闸逃生口入口按钮（此前只有 POST /meta 接口没有页面）
// 覆盖：① 入场条件（done + 最近审查 FAIL + 原因含契约一致性机器闸字样）② 确认后 POST /meta contractWaiver:true
// ③ 取消不调接口 ④ 已确认态变「已确认（确认人 · 时间）」，再点=撤销 contractWaiver:false ⑤ 非契约 FAIL 不出现
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { AppContext, type AppCtx } from "../state/AppContext";
import { ContractWaiverButton } from "./ContractWaiverButton";
import type { Ticket } from "../model";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args) }));

const uiConfirmMock = vi.fn();
vi.mock("../ui", () => ({ uiConfirm: (...a: unknown[]) => uiConfirmMock(...a) }));

const doneArt = { at: "2026-06-01T08:00:00.000Z", verdict: "FAIL", ref: "x", reply: "……审查正文……\n---\n契约一致性硬闸（契约锚 HLKCRM-9000）：以下 1 条实际调用的 API 路径不在本端契约中……契约外端点" };
const gateFail: Ticket = {
  id: "HLKCRM-9001", stage: "done", updatedAt: "2026-06-01T08:00:00.000Z",
  artifacts: { done: doneArt } as any,
};
// done + FAIL 但失败原因与契约无关（如构建失败）→ 逃生口不该出现
const plainFail: Ticket = {
  ...gateFail, id: "HLKCRM-9002",
  artifacts: { done: { ...doneArt, reply: "构建失败：tsc 报错 3 处，修复后重推" } } as any,
};

function ctx(): AppCtx {
  return {
    state: { tickets: {} }, roles: {}, project: "", selected: "", busyList: [],
    onSelect: vi.fn(), onRefresh: vi.fn(() => Promise.resolve()), tickets: {},
    onSelectTicket: vi.fn(), refresh: vi.fn(() => Promise.resolve()), onError: vi.fn(),
  };
}
const renderBtn = (t: Ticket) => render(<AppContext.Provider value={ctx()}><ContractWaiverButton t={t}/></AppContext.Provider>);

beforeEach(() => {
  apiMock.mockReset().mockResolvedValue({ ok: true });
  uiConfirmMock.mockReset().mockResolvedValue(false);
});

describe("ContractWaiverButton：契约硬闸逃生口入口", () => {
  test("命中条件（done + FAIL + 契约一致性硬闸字样）→ 显示安静按钮「确认有意新增端点」", () => {
    renderBtn(gateFail);
    expect(screen.getByRole("button", { name: "确认有意新增端点" })).toBeInTheDocument();
  });

  test("非契约原因 FAIL / 非 done 阶段 / PASS → 不出现（宁缺勿滥）", () => {
    const { unmount } = renderBtn(plainFail);
    expect(screen.queryByRole("button", { name: /确认有意新增端点/ })).toBeNull();
    unmount();
    renderBtn({ ...gateFail, stage: "developing" }); // 回炉后不亮（后端也会自动作废）
    expect(screen.queryByRole("button", { name: /确认有意新增端点/ })).toBeNull();
    unmount();
    renderBtn({ ...gateFail, artifacts: { done: { ...doneArt, verdict: "PASS" } } as any });
    expect(screen.queryByRole("button", { name: /确认有意新增端点/ })).toBeNull();
  });

  test("点击 → uiConfirm 说明影响；取消不调 /meta", async () => {
    uiConfirmMock.mockResolvedValue(false);
    renderBtn(gateFail);
    fireEvent.click(screen.getByRole("button", { name: "确认有意新增端点" }));
    await waitFor(() => expect(uiConfirmMock).toHaveBeenCalledTimes(1));
    expect(uiConfirmMock.mock.calls[0][0]).toContain("有意新增");
    expect(uiConfirmMock.mock.calls[0][0]).toContain("回炉");
    expect(apiMock).not.toHaveBeenCalled();
  });

  test("确认 → POST /meta {contractWaiver:true} 并刷新", async () => {
    uiConfirmMock.mockResolvedValue(true);
    renderBtn(gateFail);
    fireEvent.click(screen.getByRole("button", { name: "确认有意新增端点" }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("/meta", { id: gateFail.id, contractWaiver: true }));
  });

  test("已确认态：按钮变「已确认（确认人 · 时间）」，再点撤销 → contractWaiver:false", async () => {
    uiConfirmMock.mockResolvedValue(true);
    const confirmed: Ticket = { ...gateFail, contractWaiver: true, contractWaiverBy: "甲", contractWaiverAt: "2026-06-02T09:30:00.000Z" };
    renderBtn(confirmed);
    const btn = screen.getByRole("button", { name: /已确认/ });
    expect(btn).toHaveTextContent("已确认（甲");
    expect(btn.textContent).toContain("甲 ·");
    expect(btn.textContent).toContain("2026"); // 时间已格式化进按钮文案
    fireEvent.click(btn);
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("/meta", { id: confirmed.id, contractWaiver: false }));
    expect(uiConfirmMock.mock.calls[0][0]).toContain("撤除");
  });
});
