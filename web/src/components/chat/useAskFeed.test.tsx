import { beforeEach, expect, test, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { api } from "../../api";
import { useAskFeed } from "./useAskFeed";

const handlers = new Set<(ev: object) => void>();
vi.mock("../../lib/sse", () => ({ onSSE: (fn: (ev: object) => void) => {
  handlers.add(fn);
  return () => handlers.delete(fn);
} }));
vi.mock("../../api", () => ({ api: vi.fn() }));
const key = "c-1:pi";
const row = (id: string, state = "pending") => ({ id, question: id !== "batch", summary: `问题${id}`, state, origin: { session: key }, deadlineAt: Date.now() + 60000 });
let rows: ReturnType<typeof row>[];
const emit = (ev: object) => act(async () => { handlers.forEach(h => h(ev)); });
beforeEach(() => {
  rows = [row("a")];
  vi.mocked(api).mockReset().mockImplementation(async path => {
    if (path === "/decisions?session=c-1%3Api") return { decisions: rows };
    const id = path.split("/").pop();
    return { id, state: "pending", items: id === "batch" ? [{ itemId: "x" }] : [], answers: id === "filled" ? { values: { answer: "ok" } } : null };
  });
});

test("按 session 拉投影，再查详情排除非问题、已有答案、历史过期及其他会话", async () => {
  rows.push(row("batch"), row("filled"), row("b"), row("old", "expired"), { ...row("other"), origin: { session: "other" } });
  const { result } = renderHook(() => useAskFeed(key));
  await waitFor(() => expect(result.current.askItems.map(i => i.question)).toEqual(["问题a", "问题b"]));
  expect(result.current.askItems[0].stale).toBeFalsy();
  expect(api).not.toHaveBeenCalledWith("/decisions/batch");
  expect(api).toHaveBeenCalledWith("/decisions/filled");
});

test("非问题不得作答；已有 answers 字段的完整问题投影无需再拉详情", async () => {
  vi.mocked(api).mockResolvedValueOnce({ decisions: [
    { ...row("other"), question: false, items: [], answers: null },
    { ...row("a"), answers: null },
    { ...row("filled"), answers: { values: { answer: "已答" } } },
  ] });
  const { result } = renderHook(() => useAskFeed(key));
  await waitFor(() => expect(result.current.askItems.map(q => q.id)).toEqual(["a"]));
  expect(api).toHaveBeenCalledTimes(1);
});

test("ask new 只触发重拉，重复通知不覆盖或增卡，pi:decision 收掉已答和取消", async () => {
  const { result } = renderHook(() => useAskFeed(key));
  await waitFor(() => expect(result.current.askItems).toHaveLength(1));
  rows.push(row("b"));
  const frame = { type: "ask", event: "new", id: "ask-b", key, recordId: "b", question: "非真值", options: ["是"] };
  await emit({ ...frame, key: "other" });
  expect(result.current.askItems).toHaveLength(1);
  await emit(frame);
  await emit(frame);
  expect(result.current.askItems.map(i => i.question)).toEqual(["问题a", "问题b"]);
  expect(result.current.askItems[1].options).toEqual(["是"]);
  rows = [row("a", "cancelled"), row("b", "answered")];
  await emit({ type: "pi:decision", id: "b" });
  expect(result.current.askItems).toEqual([]);
});

test("已展示问题 expired 才转 stale，关闭后不因重拉复活", async () => {
  const { result } = renderHook(() => useAskFeed(key));
  await waitFor(() => expect(result.current.askItems).toHaveLength(1));
  rows = [row("a", "expired")];
  await emit({ type: "pi:decision", id: "a" });
  expect(result.current.askItems[0]).toMatchObject({ question: "问题a", stale: true });
  act(() => result.current.dismiss("a"));
  await act(() => result.current.reload());
  expect(result.current.askItems).toEqual([]);
});

test("未选会话不查询，换会话和乱序响应不串卡", async () => {
  const { result, rerender } = renderHook((s: string) => useAskFeed(s), { initialProps: "" });
  expect(api).not.toHaveBeenCalled();
  let finish!: (r: object) => void;
  vi.mocked(api).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  rerender(key);
  await act(() => result.current.reload());
  await act(async () => finish({ decisions: [row("late")] }));
  expect(result.current.askItems.map(i => i.recordId)).toEqual(["a"]);
  rerender("");
  expect(result.current.askItems).toEqual([]);
});

test("单条详情失败不掩盖其他卡或阻止终态收卡，失败行保留旧输入载体", async () => {
  rows.push(row("b"));
  const { result } = renderHook(() => useAskFeed(key));
  await waitFor(() => expect(result.current.askItems).toHaveLength(2));
  rows = [row("a"), row("b", "answered"), row("c")];
  vi.mocked(api).mockResolvedValueOnce({ decisions: rows }).mockRejectedValueOnce(new Error("网络异常"));
  await emit({ type: "pi:decision", id: "b" });
  expect(result.current.askItems.map(i => i.id)).toEqual(["a", "c"]);
});

test("列表缺行再查详情：未过期仍保留，确认 404 才转只读", async () => {
  const { result } = renderHook(() => useAskFeed(key));
  await waitFor(() => expect(result.current.askItems).toHaveLength(1));
  rows = [];
  await emit({ type: "pi:decision" });
  expect(result.current.askItems[0]).toMatchObject({ question: "问题a" });
  expect(result.current.askItems[0].stale).toBeFalsy();
  vi.mocked(api).mockResolvedValueOnce({ decisions: [] }).mockRejectedValueOnce(Object.assign(new Error(), { status: 404 }));
  await emit({ type: "pi:decision" });
  expect(result.current.askItems[0].stale).toBe(true);
});

test("没有 SSE 的期限到达时重查后端，pending 不靠本地时间判过期", async () => {
  vi.useFakeTimers();
  try {
    rows[0].deadlineAt = Date.now() + 5000;
    const { result } = renderHook(() => useAskFeed(key));
    await act(() => result.current.reload());
    await act(() => vi.advanceTimersByTimeAsync(4999));
    expect(result.current.askItems[0].stale).toBeFalsy();
    rows = [row("a", "expired")];
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(result.current.askItems[0].stale).toBe(true);
  } finally { vi.useRealTimers(); }
});

test("换会话后旧卡迟到的提交结果不能清掉新会话的卡", async () => {
  const { result, rerender } = renderHook((s: string) => useAskFeed(s), { initialProps: key });
  await waitFor(() => expect(result.current.askItems).toHaveLength(1));
  const old = result.current;
  vi.mocked(api).mockResolvedValueOnce({ decisions: [{ ...row("b"), origin: { session: "new" } }] });
  rerender("new");
  await waitFor(() => expect(result.current.askItems[0]?.id).toBe("b"));
  act(() => old.dismiss("a"));
  await act(() => old.reload());
  expect(result.current.askItems[0]?.id).toBe("b");
});

test("列表仍 pending 且未到期，详情暂时 404 不是双查无，不能误判 stale", async () => {
  const { result } = renderHook(() => useAskFeed(key));
  await waitFor(() => expect(result.current.askItems).toHaveLength(1));
  vi.mocked(api).mockResolvedValueOnce({ decisions: rows }).mockRejectedValueOnce(Object.assign(new Error(), { status: 404 }));
  await emit({ type: "pi:decision" });
  expect(result.current.askItems).toHaveLength(1);
  expect(result.current.askItems[0].stale).toBeFalsy();
});

test("带线号的旧插件帧只对当前线可见；仅显式有 expiresAt 的降级帧到期退出待答", async () => {
  vi.useFakeTimers();
  try {
    rows = [];
    const { result } = renderHook(() => useAskFeed(key, 2));
    const frame = { type: "ask", event: "new", question: "选择", expiresAt: Date.now() + 1000 };
    await emit({ ...frame, id: "other", key: `${key}#3` });
    await emit({ ...frame, id: "plugin", key: `${key}#2` });
    await emit({ ...frame, id: "plain", key, expiresAt: undefined });
    expect(result.current.askItems.map(q => q.id)).toEqual(["plugin", "plain"]);
    await act(() => vi.advanceTimersByTimeAsync(1100));
    expect(result.current.askItems.map(q => q.id)).toEqual(["plain"]);
  } finally { vi.useRealTimers(); }
});


test("pending 提案从决策列表派生（无实时帧也能显示批准卡）；cancelled 提案不显示", async () => {
  rows = [row("a"), row("batch")];
  const { result } = renderHook(() => useAskFeed(key));
  await waitFor(() => expect(result.current.proposals.map(p => p.recordId)).toEqual(["batch"]));
  expect(result.current.proposals[0]).toMatchObject({ id: "batch", question: "问题batch" });
  rows = [row("a"), row("batch", "cancelled")];
  await emit({ type: "pi:decision", id: "batch" });
  expect(result.current.proposals).toEqual([]);
});


test("刷新只派生待答（pending）提案；已批准/已完成/失败提案不再重弹；实时帧仍保留", async () => {
  rows = [row("a"), { ...row("doneP"), question: false, state: "done" }, { ...row("failedP"), question: false, state: "failed" }];
  const { result } = renderHook(() => useAskFeed(key));
  await waitFor(() => expect(result.current.askItems).toHaveLength(1));
  expect(result.current.proposals).toEqual([]); // done/failed 不派生
  rows = [row("a"), { ...row("p1"), question: false, state: "pending" }];
  await emit({ type: "pi:decision" });
  await waitFor(() => expect(result.current.proposals.map(p => p.recordId)).toEqual(["p1"]));
  // 实时帧驱动的已批准提案仍显示（旧行为）
  rows = [row("a"), { ...row("p1"), question: false, state: "done" }];
  await emit({ type: "ask", event: "new", key, recordId: "p1", id: "ask-p1", question: "批", options: [] });
  await emit({ type: "pi:decision", id: "p1" });
  await waitFor(() => expect(result.current.proposals.map(p => p.recordId)).toEqual(["p1"]));
});
