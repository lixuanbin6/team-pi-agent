// DecisionList.test.tsx — 待确认决策列表面板测试（统一决策阶段二·任务 6）
// 覆盖：⑦deadlineAt 升序渲染（乱序输入） ⑧十态徽标 label 正确 ⑨pi:decision 事件增删条目（mock SSE 回调，useDecisionFeed） ⑩两卡并存不互相覆盖
// vi.mock 必须在模块顶层（vitest 提升机制）：桩数据放顶层 holder，用例内改 holder 内容
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { DecisionList, useDecisionFeed, type DecisionListItem } from "./DecisionList";

const sseHandlers: Array<(ev: any) => void> = [];
const feedHolder: { data: { decisions: DecisionListItem[] } } = {
  data: { decisions: [{ id: "dc-1", state: "pending", label: "待答", deadlineAt: 1, summary: "初始" }] },
};

vi.mock("../../api", () => ({
  api: vi.fn(() => Promise.resolve(feedHolder.data)),
  base: "/api",
}));
vi.mock("../../lib/sse", () => ({
  onSSE: vi.fn((h: (ev: any) => void) => {
    sseHandlers.push(h);
    return () => { const i = sseHandlers.indexOf(h); if (i >= 0) sseHandlers.splice(i, 1); };
  }),
  onSseDown: vi.fn(() => () => {}),
}));

const items = (): DecisionListItem[] => [
  { id: "dc-2", state: "pending", label: "待答", deadlineAt: 200, summary: "后到的提问" },
  { id: "dc-1", state: "answered", label: "已答", deadlineAt: 100, summary: "先到的提问" },
  { id: "dc-3", state: "cancelled", label: "撤销" },
];

describe("DecisionList（纯渲染）", () => {
  test("⑦按 deadlineAt 升序渲染，无 deadline 排最前", () => {
    render(<DecisionList items={items()} />);
    const rows = screen.getAllByRole("listitem").map((r) => r.getAttribute("data-id"));
    expect(rows).toEqual(["dc-3", "dc-1", "dc-2"]);
  });

  test("⑧十态徽标 label 来自后端（渲染传入的 label）", () => {
    render(<DecisionList items={[{ id: "dc-9", state: "verify", label: "待核实" }]} />);
    expect(screen.getByText("待核实")).toBeTruthy();
  });

  test("⑩两卡并存渲染两行不互相覆盖", () => {
    render(<DecisionList items={[{ id: "dc-a", state: "pending", label: "待答", summary: "甲" }, { id: "dc-b", state: "pending", label: "待答", summary: "乙" }]} />);
    expect(screen.getByText("甲")).toBeTruthy();
    expect(screen.getByText("乙")).toBeTruthy();
    expect(screen.getAllByRole("listitem").length).toBe(2);
  });

  test("行点击触发 onOpen(id)", () => {
    const onOpen = vi.fn();
    render(<DecisionList items={[{ id: "dc-1", state: "pending", label: "待答", summary: "点我" }]} onOpen={onOpen} />);
    fireEvent.click(screen.getByText("点我"));
    expect(onOpen).toHaveBeenCalledWith("dc-1");
  });
});

describe("useDecisionFeed（⑨pi:decision 事件增删条目）", () => {
  beforeEach(() => { sseHandlers.length = 0; });
  afterEach(() => { vi.clearAllMocks(); });

  test("挂载拉取列表；pi:decision 事件触发重拉（增删条目反映后端状态）", async () => {
    const { renderHook, waitFor } = await import("@testing-library/react");
    const { useDecisionFeed: useFeed } = await import("./DecisionList");
    const { result } = renderHook(() => useFeed());
    await waitFor(() => expect(result.current.items.length).toBe(1));
    // 模拟后端状态变化（新增一条），SSE 推 pi:decision → hook 重拉
    feedHolder.data = { decisions: [...feedHolder.data.decisions, { id: "dc-2", state: "answered", label: "已答", deadlineAt: 2, summary: "新增" }] };
    for (const h of [...sseHandlers]) h({ type: "pi:decision", id: "dc-2", state: "answered" });
    await waitFor(() => expect(result.current.items.length).toBe(2));
    expect(result.current.items.map((i) => i.id).sort()).toEqual(["dc-1", "dc-2"]);
  });
});
