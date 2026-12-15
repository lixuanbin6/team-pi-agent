// AskCard.test.tsx — 公共提问卡组件测试（统一决策阶段二·任务 6）
// 覆盖：①问题/选项渲染 ②点选项回调 ③自定义输入提交 ④取消按钮回调
// ⑤已取消记录只读（徽标+选项禁用） ⑥多问 props 渲染多题
// 纯受控组件：不发请求，全部断言回调被调
import { describe, test, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { AskCard, type AskCardProps } from "./AskCard";

function baseProps(overrides: Partial<AskCardProps> = {}): AskCardProps {
  return {
    ask: { id: "ask-1", question: "按上表创建父任务+6个子任务？", options: ["确认创建", "暂不创建"], recordId: "dc-7" },
    onAnswer: vi.fn(),
    onDismiss: vi.fn(),
    ...overrides,
  };
}

describe("AskCard", () => {
  test("①渲染问题与选项", () => {
    render(<AskCard {...baseProps()} />);
    expect(screen.getByText("按上表创建父任务+6个子任务？")).toBeTruthy();
    expect(screen.getByText("确认创建")).toBeTruthy();
    expect(screen.getByText("暂不创建")).toBeTruthy();
  });

  test("②点选项触发 onAnswer(选项文本)", () => {
    const onAnswer = vi.fn();
    render(<AskCard {...baseProps({ onAnswer })} />);
    fireEvent.click(screen.getByText("确认创建"));
    expect(onAnswer).toHaveBeenCalledWith("确认创建");
  });

  test("③自定义输入提交触发 onAnswer(输入值)", () => {
    const onAnswer = vi.fn();
    render(<AskCard {...baseProps({ onAnswer })} />);
    const input = screen.getByPlaceholderText("自定义答案…") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "标题改成 A" } });
    fireEvent.click(screen.getByText("发送"));
    expect(onAnswer).toHaveBeenCalledWith("标题改成 A");
  });

  test("④取消按钮触发 onDismiss", () => {
    const onDismiss = vi.fn();
    render(<AskCard {...baseProps({ onDismiss })} />);
    fireEvent.click(screen.getByLabelText("关闭"));
    expect(onDismiss).toHaveBeenCalled();
  });

  test("⑤已取消记录：只读徽标、选项与输入禁用", () => {
    render(<AskCard {...baseProps({ ask: { ...baseProps().ask, cancelled: true } })} />);
    expect(screen.getByText("已取消")).toBeTruthy();
    const opt = screen.getByText("确认创建") as HTMLButtonElement;
    expect(opt.disabled).toBe(true);
    expect(screen.queryByPlaceholderText("自定义答案…")).toBeNull();
  });

  test("⑥多问 props 渲染多题", () => {
    render(<AskCard {...baseProps({ questions: [{ question: "Q1 拆分粒度" }, { question: "Q2 标题" }] })} />);
    expect(screen.getByText("Q1 拆分粒度")).toBeTruthy();
    expect(screen.getByText("Q2 标题")).toBeTruthy();
  });
});
