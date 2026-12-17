import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";
import { api } from "../../api";
import { useAuth } from "../../stores/auth";
import type { Ticket } from "../../model";
import { Chat } from "../Chat";
import { ConvsPage } from "../ConvsPage";

const handlers = new Set<(ev: object) => void>();
vi.mock("../../lib/sse", () => ({
  onSSE: (fn: (ev: object) => void) => { handlers.add(fn); return () => handlers.delete(fn); },
  onSseDown: () => () => {},
}));
vi.mock("../../api", () => ({ api: vi.fn(), base: "", authHeaders: () => ({}) }));
vi.mock("../../state/AppContext", () => ({ useApp: () => ({ project: "", tickets: {}, roles: {}, busyList: [], onError: vi.fn() }) }));
const key = "c-1:pi";
const emit = (event: object) => act(async () => { handlers.forEach(fn => fn({ key, type: "ask", event: "new", ...event })); });
const row = (id: string) => ({ id, question: id !== "dc-3", state: "pending", summary: `原文${id}` });
let rows: ReturnType<typeof row>[];
let error = "";
const writes: unknown[] = [];
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("pi:lastConvC", key);
  useAuth.setState({ operator: "小明" });
  rows = [row("dc-1"), row("dc-2")];
  writes.length = 0;
  error = "";
  vi.mocked(api).mockImplementation(async (path, body) => {
    if (body) {
      writes.push([path, body]);
      if (error) throw new Error(error);
      return { ok: true };
    }
    if (path === "/decisions?session=c-1%3Api") return { decisions: rows };
    if (path === "/decisions") return { decisions: rows.filter(r => !r.question) };
    if (path.startsWith("/decisions/")) return { id: path.split("/").pop(), state: "pending", answers: null,
      items: path.endsWith("dc-3") ? [{ itemId: "i1", title: "父任务", status: "pending" }] : [] };
    if (path.startsWith("/history")) return { msgs: [] };
    if (path.startsWith("/queue")) return { queue: [] };
    if (path === "/workspaces") return { list: [] };
    return [];
  });
});

test.each(["Chat", "ConvsPage"])("%s 多卡独立作答，失败可重试；过期回填草稿不自动发", async page => {
  if (page === "Chat") render(<Chat ticket={{ id: "c-1", stage: "picked" } as Ticket} initialRole="pi" aliasMap={{}} />);
  else render(<ConvsPage onError={vi.fn()} />);
  const composer = await screen.findByPlaceholderText("有 2 项待确认——先处理上方卡片");
  expect(composer).toBeDisabled();
  expect(screen.getAllByText(/pi 请你确认/)).toHaveLength(2);
  const list = screen.getByRole("region", { name: "待确认卡片" });
  expect(list.parentElement?.nextElementSibling).toContainElement(composer);
  fireEvent.click(within(list).getAllByText("收起")[0]);
  expect(composer).toBeDisabled();
  expect(writes).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /2 项.*展开/ }));
  const [one, two] = screen.getAllByPlaceholderText("自定义答案…");
  fireEvent.change(one, { target: { value: "先别动" } });
  fireEvent.change(two, { target: { value: "执行" } });
  error = "写入失败";
  fireEvent.click(screen.getAllByText("提交")[1]);
  expect(await screen.findByRole("alert")).toHaveTextContent("写入失败");
  expect(two).toHaveValue("执行");
  expect(writes).toEqual([["/decisions/dc-2/answers", { by: "小明", values: { answer: "执行" } }]]);
  error = "";
  rows[1].state = "answered";
  fireEvent.click(screen.getAllByText("提交")[1]);
  await waitFor(() => expect(composer).toHaveAttribute("placeholder", "有 1 项待确认——先处理上方卡片"));
  expect(screen.getByPlaceholderText("自定义答案…")).toHaveValue("先别动");
  rows[0].state = "expired";
  await emit({ type: "pi:decision", id: "dc-1" });
  // 新规格：过期/失效卡不再阻塞 composer（旧规格为 disabled，属审查违规③持续阻塞）；
  expect(composer).toBeEnabled();
  fireEvent.click(screen.getByText("重新发起"));
  expect(composer).toBeEnabled();
  expect(composer).toHaveValue("原文dc-1");
  expect(writes).toHaveLength(2);
});

test("无 recordId 的降级提问可并存、只向 /ask 提交，各自收卡", async () => {
  rows = [];
  render(<ConvsPage onError={vi.fn()} />);
  await emit({ id: "a", question: "第一题", options: ["继续"] });
  await emit({ id: "b", question: "第二题" });
  const composer = screen.getByPlaceholderText("有 2 项待确认——先处理上方卡片");
  fireEvent.click(screen.getByText("继续"));
  expect(writes).toHaveLength(0);
  fireEvent.click(screen.getAllByText("提交")[0]);
  await waitFor(() => expect(screen.queryByText("第一题")).toBeNull());
  expect(writes).toEqual([["/ask", { id: "a", answer: "继续" }]]);
  expect(screen.getByText("第二题")).toBeVisible();
  await act(async () => fireEvent.click(screen.getByLabelText("取消本次提问")));
  expect(writes[1]).toEqual(["/ask", { id: "b", answer: "__cancel__" }]);
  expect(composer).toBeEnabled();
});

test("提案通知不替换待答，不提供自由作答，仍走批准 API", async () => {
  rows = [row("dc-1")];
  render(<ConvsPage onError={vi.fn()} />);
  await screen.findByText("原文dc-1");
  rows.push(row("dc-3"));
  await emit({ id: "propose", recordId: "dc-3", question: "提案" });
  expect(screen.getAllByPlaceholderText("自定义答案…")).toHaveLength(1);
  const group = screen.getByRole("group", { name: "提案" });
  fireEvent.click(within(group).getByText(/批准(清单|创建|流转)/));
  expect(writes).toEqual([["/decisions/dc-3/approve", { by: "小明", itemIds: ["i1"] }]]);
  await emit({ type: "pi:decision", id: "dc-3" });
});

test("实时与刷新后的历史问题均按决策 id 和当前 operator 取消", async () => {
  render(<ConvsPage onError={vi.fn()} />);
  await screen.findByText("原文dc-1");
  await emit({ id: "ask-1", recordId: "dc-1", question: "新题" });
  const buttons = screen.getAllByLabelText("取消本次提问");
  await act(async () => fireEvent.click(buttons[0]));
  expect(screen.queryByText("原文dc-1")).toBeNull();
  await act(async () => fireEvent.click(buttons[1]));
  expect(screen.getByPlaceholderText(/输入消息/)).toBeEnabled();
  expect(writes).toEqual([["/decisions/dc-1/cancel", { by: "小明" }], ["/decisions/dc-2/cancel", { by: "小明" }]]);
});

test.each(["Chat", "ConvsPage"])("%s 移除跨会话待确认面板，非问题不生成待答卡、不阻断输入", async page => {
  rows = [{ ...row("dc-4"), question: false }];
  if (page === "Chat") render(<Chat ticket={{ id: "c-1", stage: "picked" } as Ticket} initialRole="pi" aliasMap={{}} />);
  else render(<ConvsPage onError={vi.fn()} />);
  await emit({ type: "pi:decision", id: "dc-4" });
  expect(screen.getByRole("heading", { name: "执行角色" })).toBeVisible();
  expect(screen.queryByRole("heading", { name: "待确认" })).toBeNull();
  expect(screen.queryByText("原文dc-4")).toBeNull();
  expect(screen.queryByPlaceholderText("自定义答案…")).toBeNull();
  expect(screen.queryByLabelText("取消本次提问")).toBeNull();
  expect(screen.getByPlaceholderText(/输入消息/)).toBeEnabled();
});

test("同会话授权卡保留明细，实时决策的多选与描述只影响本卡", async () => {
  rows = [row("dc-1")];
  render(<ConvsPage onError={vi.fn()} />);
  await screen.findByText("原文dc-1");
  await emit({ id: "ask-1", recordId: "dc-1", multiSelect: true, options: [{ label: "A", description: "甲" }, "B"] });
  await emit({ id: "guard", question: "放行？", options: ["允许重试一次", "放弃"], detail: "工具详情" });
  expect(screen.getByText("工具详情")).toBeVisible();
  fireEvent.click(screen.getByText("甲"));
  fireEvent.click(screen.getByText("B"));
  expect(screen.getAllByText("提交")[1]).toBeDisabled();
  await act(async () => fireEvent.click(screen.getAllByText("提交")[0]));
  expect(writes).toEqual([["/decisions/dc-1/answers", { by: "小明", values: { answer: "A、B" } }]]);
  expect(screen.getByText("放行？")).toBeVisible();
});
