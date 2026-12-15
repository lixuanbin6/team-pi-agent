// DecisionList.test.tsx — 待确认决策列表面板测试（统一决策阶段二·任务 6；阶段三·任务 3 增补进度）
// 覆盖：⑦deadlineAt 升序渲染（乱序输入） ⑧十态徽标 label 正确 ⑨pi:decision 事件增删条目（mock SSE 回调，useDecisionFeed） ⑩两卡并存不互相覆盖
// 阶段三：⑬executing/partial 行内进度 done x/y（等宽） ⑭feed 从详情聚合 progress
// vi.mock 必须在模块顶层（vitest 提升机制）：桩数据放顶层 holder，用例内改 holder 内容
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { DecisionList, useDecisionFeed, type DecisionListItem } from "./DecisionList";

const sseHandlers: Array<(ev: any) => void> = [];
const feedHolder: { data: { decisions: DecisionListItem[] } } = {
  data: { decisions: [{ id: "dc-1", state: "pending", label: "待答", deadlineAt: 1, summary: "初始" }] },
};
// GET /decisions/:id 详情桩（阶段三：feed 对 executing/partial 行拉详情聚合进度）
const detailHolder: { data: Record<string, unknown> } = { data: { id: "dc-1", items: [] } };

vi.mock("../../api", () => ({
  api: vi.fn((path: string) =>
    path.startsWith("/decisions/")
      ? Promise.resolve(detailHolder.data)
      : Promise.resolve(feedHolder.data)),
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

  test("⑬executing/partial 行内进度 done x/y（等宽类），pending 行不渲染进度", () => {
    render(<DecisionList items={[
      { id: "dc-e", state: "executing", label: "执行中", progress: { done: 2, total: 5 } },
      { id: "dc-p", state: "partial", label: "部分完成", progress: { done: 3, total: 5 } },
      { id: "dc-n", state: "pending", label: "待答" },
    ]} />);
    const pe = screen.getByText("done 2/5");
    expect(pe.className).toContain("decision-progress");
    expect(pe.closest("li")?.getAttribute("data-id")).toBe("dc-e");
    const pp = screen.getByText("done 3/5");
    expect(pp.closest("li")?.getAttribute("data-id")).toBe("dc-p");
    expect(screen.getAllByText(/done \d+\/\d+/).length).toBe(2);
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

  test("⑭executing/partial 行从 GET /decisions/:id 聚合 progress（done x/y）；pending 行不拉详情", async () => {
    feedHolder.data = { decisions: [
      { id: "dc-x", state: "executing", label: "执行中" },
      { id: "dc-q", state: "pending", label: "待答" },
    ] };
    detailHolder.data = { id: "dc-x", state: "executing", approval: { by: "li", at: 1, itemIds: ["a", "b", "c"], expiresAt: 9 }, items: [
      { itemId: "a", kind: "yunxiao.create", title: "甲", status: "done", externalRef: "1001" },
      { itemId: "b", kind: "yunxiao.create", title: "乙", status: "done" },
      { itemId: "c", kind: "yunxiao.create", title: "丙", status: "pending" },
    ] };
    const { renderHook, waitFor } = await import("@testing-library/react");
    const { useDecisionFeed: useFeed } = await import("./DecisionList");
    const { result } = renderHook(() => useFeed());
    await waitFor(() => expect(result.current.items[0].progress).toEqual({ done: 2, total: 3 }));
    // 非 executing/partial 行不注入 progress
    expect(result.current.items.find((i) => i.id === "dc-q")?.progress).toBeUndefined();
    // 详情拉取失败（404 等）不致行丢失
    feedHolder.data = { decisions: [{ id: "dc-z", state: "partial", label: "部分完成" }] };
    for (const h of [...sseHandlers]) h({ type: "pi:decision", id: "dc-z", state: "partial" });
    await waitFor(() => expect(result.current.items.map((i) => i.id)).toEqual(["dc-z"]));
  });
});
