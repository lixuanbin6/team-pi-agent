// TicketList.test.tsx — vitest 组件测试（PLAN-v12 E 组 c）：工单行 PlanDate 日期胶囊
// 覆盖行为：① 空值只显示「--」且无清除按钮 ② 点击值胶囊程序化拉起原生 picker（showPicker；受限环境走 show-fallback 兜底）
// ③ 原生 input 选完即回写 onPick ④ 已设值显示日期并可一键清除（onClear）
// 挂载方式：真实 <TicketList/>（PlanDate 是其内部组件，不导出）+ AppContext 注入 + zustand store 置为已加载；
// 网络层桩：vi.mock 掉 ../api——TicketList/stores/ticket 的一切请求都打在桩上。
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { AppContext, type AppCtx } from "../state/AppContext";
import { useTicketStore } from "../stores/ticket";
import { TicketList } from "./TicketList";
import type { Ticket } from "../model";

vi.mock("../api", () => ({
  api: vi.fn(() => Promise.reject(new Error("test stub: 网络已桩掉"))),
  base: "/api",
}));

const ticket: Ticket = { id: "HLKCRM-1234", stage: "developing", updatedAt: "2026-06-01T08:00:00.000Z" };

function appCtx(): AppCtx {
  return {
    state: { tickets: {} }, roles: {}, project: "", selected: "",
    onSelect: vi.fn(), busyList: [],
    onRefresh: vi.fn(() => Promise.resolve()), tickets: {},
    onSelectTicket: vi.fn(), refresh: vi.fn(() => Promise.resolve()), onError: vi.fn(),
  };
}

function listProps(tickets: Record<string, Ticket>) {
  return {
    tickets, busy: [] as string[],
    onChat: vi.fn(), advance: vi.fn(), pickerFor: vi.fn(), showArtifacts: vi.fn(),
    setAlias: vi.fn(), setSprint: vi.fn(), setRelated: vi.fn(), patchPlan: vi.fn(),
    yxDrift: vi.fn(() => false), openTicketMenu: vi.fn(),
  };
}

function renderList(tickets: Record<string, Ticket>) {
  const props = listProps(tickets);
  const view = render(
    <AppContext.Provider value={appCtx()}>
      <TicketList {...props} />
    </AppContext.Provider>,
  );
  return { props, ...view };
}

// happy-dom 对 showPicker 的支持不确定——统一用测试替身覆盖原型，行为跨环境确定。
// mock.instances[0] 记录 this，可断言「点的是哪个 input 的 picker」。
const showPicker = vi.fn();
const inputProto = HTMLInputElement.prototype as unknown as Record<string, unknown>;
const origShowPicker = inputProto.showPicker;

beforeEach(() => {
  useTicketStore.setState({ loaded: true, loadError: null, state: { tickets: {} }, selected: "" });
  inputProto.showPicker = showPicker;
  showPicker.mockClear();
});
afterEach(() => {
  if (origShowPicker === undefined) delete inputProto.showPicker;
  else inputProto.showPicker = origShowPicker;
});

describe("PlanDate 日期胶囊（TicketList 行内）", () => {
  test("空值只显示「--」，不出清除按钮；原生 date input 存在且为空", () => {
    const { container } = renderList({ [ticket.id]: { ...ticket } });
    expect(container.querySelector(".plan-date-val")).toHaveTextContent("--");
    expect(container.querySelector(".plan-date-val")).toHaveAttribute("title", "计划开始：点击设置");
    expect(screen.queryByLabelText("清除计划开始")).toBeNull();
    expect(screen.queryByLabelText("清除计划完成")).toBeNull();
    const input = screen.getByLabelText("计划开始");
    expect(input).toHaveAttribute("type", "date");
    expect(input).toHaveValue("");
  });

  test("点击值胶囊 → showPicker 拉起原生 picker（目标就是该胶囊的 date input）", () => {
    const { container } = renderList({ [ticket.id]: { ...ticket } });
    fireEvent.click(container.querySelector(".plan-date-val")!);
    expect(showPicker).toHaveBeenCalledTimes(1);
    expect(showPicker.mock.instances[0]).toBe(screen.getByLabelText("计划开始"));
  });

  test("showPicker 受限环境兜底：胶囊点击后 date input 临时露出（show-fallback）", () => {
    inputProto.showPicker = () => { throw new Error("not supported"); }; // 模拟 Chromium 之外的受限环境
    const { container } = renderList({ [ticket.id]: { ...ticket } });
    fireEvent.click(container.querySelector(".plan-date-val")!);
    expect((screen.getByLabelText("计划开始") as HTMLInputElement).classList.contains("show-fallback")).toBe(true);
  });

  test("选完日期即回写 onPick（patchPlan 落库）", () => {
    const { props } = renderList({ [ticket.id]: { ...ticket } });
    fireEvent.change(screen.getByLabelText("计划开始"), { target: { value: "2026-06-20" } });
    expect(props.patchPlan).toHaveBeenCalledWith(ticket, { planStart: "2026-06-20" });
  });

  test("已设值显示日期 + 一键清除：× 调 onClear（patchPlan 置空），另一空值列不受影响", () => {
    const { props, container } = renderList({ [ticket.id]: { ...ticket, planEnd: "2026-07-01" } });
    // 有值列：显示日期，title 带操作提示，出清除按钮
    const endClear = screen.getByLabelText("清除计划完成");
    const endPill = endClear.closest(".plan-date")!.querySelector(".plan-date-val")!;
    expect(endPill).toHaveTextContent("2026-07-01");
    expect(endPill).toHaveAttribute("title", "计划完成：2026-07-01（点击修改 · 点 × 清除）");
    // 空值列：仍显示「--」且无清除按钮
    expect(container.querySelector(".plan-date-val")).toHaveTextContent("--");
    expect(screen.queryByLabelText("清除计划开始")).toBeNull();

    fireEvent.click(endClear);
    expect(props.patchPlan).toHaveBeenCalledWith({ ...ticket, planEnd: "2026-07-01" }, { planEnd: "" });
  });
});

describe("ContractWaiverButton 行内入口（TicketList tl-ops）", () => {
  const gateFail: Ticket = { id: "HLKCRM-9001", stage: "done", updatedAt: "2026-06-01T08:00:00.000Z",
    artifacts: { done: { at: "", verdict: "FAIL", ref: "x", reply: "审查正文……契约一致性硬闸（契约锚 HLKCRM-9000）：契约外端点 /api/x" } as any } };
  const plainFail: Ticket = { id: "HLKCRM-9002", stage: "done", updatedAt: "2026-06-01T08:00:00.000Z",
    artifacts: { done: { at: "", verdict: "FAIL", ref: "x", reply: "构建失败：tsc 报错" } as any } };

  test("done + FAIL + 契约机器闸字样 → 行操作区出现「确认有意新增端点」；非契约 FAIL 行不出现", () => {
    const { container } = renderList({ [gateFail.id]: gateFail, [plainFail.id]: plainFail });
    const btn = screen.getByRole("button", { name: "确认有意新增端点" });
    expect(btn.closest(".tl-ops")).not.toBeNull(); // 安静行内按钮落在操作列
    // 两行都在时只有命中契约闸字样的那行亮按钮（跳过表头的 .tl-ops 列，只看数据行）
    const ops = container.querySelectorAll(".tl-rowwrap .tl-ops");
    expect(ops[1]!.textContent).not.toContain("确认有意新增端点");
  });
});
