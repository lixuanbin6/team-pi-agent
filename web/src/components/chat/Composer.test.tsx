// Composer.test.tsx — vitest 组件测试（PLAN-v12 E 组 a）：模型搜索 combobox
// 覆盖行为：① 输入过滤（按模型名 / provider 全名，无匹配提示）② provider/模型名展示（按钮态与选项态）
// ③ 键盘 ↑↓ 循环移动 + Enter 确认（onPick / thinking 联动 / 最近使用落盘 / 菜单关闭）
// 网络层桩：Composer 的 api 仅在「点击 ctx 用量编辑」时使用，这里把整个 api 模块 mock 掉——
// 用例树里任何意外请求都会打到桩上而不是真网络。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Composer, type ComposerProps } from "./Composer";
import type { ModelGroup } from "../../ui";

vi.mock("../../api", () => ({
  api: vi.fn(() => Promise.reject(new Error("test stub: 网络已桩掉"))),
  base: "/api",
}));

const groups: ModelGroup[] = [
  {
    provider: "anthropic",
    models: [
      { id: "claude-opus-4-6", name: "Claude Opus 4.6", reasoning: true, levels: ["off", "low", "high"], contextWindow: 200000 },
      { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", reasoning: false, levels: ["low", "high"] },
    ],
  },
  { provider: "openai", models: [{ id: "gpt-5.2", name: "GPT-5.2", reasoning: true, levels: ["high"] }] },
];

function baseProps(): ComposerProps {
  return {
    message: "", setMessage: vi.fn(), send: vi.fn(), busy: false,
    imgPreview: "", setImgPreview: vi.fn(),
    curModel: { ...groups[0].models[0], provider: "anthropic" },
    activeModel: "anthropic/claude-opus-4-6",
    modelRef: "anthropic/claude-opus-4-6",
    setModelRef: vi.fn(), thinking: "high", setThinking: vi.fn(),
    groups, role: "developer", curSeq: 0,
    onError: vi.fn(), stop: vi.fn(),
  };
}

function openMenu(props = baseProps()) {
  const p = props;
  const { container } = render(<Composer {...p} />);
  fireEvent.click(screen.getByRole("button", { name: "模型" }));
  const input = screen.getByLabelText("搜索模型"); // role=combobox 的搜索框
  const opts = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
  return { p, container, input, opts };
}

beforeEach(() => localStorage.clear());

describe("ModelCombobox（Composer 内）", () => {
  test("按钮态与选项态都展示 provider/模型名；当前选中项打 ✓", () => {
    const { container } = render(<Composer {...baseProps()} />);
    const btn = screen.getByRole("button", { name: "模型" });
    // 关闭态：按钮显示 provider 前缀 + 模型名，title 是 provider/id 全名
    expect(btn).toHaveTextContent("anthropic/");
    expect(btn).toHaveTextContent("Claude Opus 4.6");
    expect(btn).toHaveAttribute("title", "anthropic/claude-opus-4-6");

    fireEvent.click(btn);
    // 选项态：按 provider 分组标签 + 每项展示名称与 provider/id 全名
    expect(container).toHaveTextContent("anthropic");
    expect(container).toHaveTextContent("openai");
    const opts = container.querySelectorAll<HTMLElement>('[role="option"]');
    expect(opts).toHaveLength(3);
    expect(opts[0]).toHaveTextContent("Claude Opus 4.6");
    expect(opts[0]).toHaveTextContent("anthropic/claude-opus-4-6");
    expect(opts[2]).toHaveTextContent("openai/gpt-5.2");
    // 当前 modelRef 对应项高亮 + ✓
    expect(opts[0]).toHaveClass("on");
    expect(opts[0]).toHaveTextContent("✓");
    expect(opts[0]).toHaveAttribute("aria-selected", "true");
  });

  test("输入过滤：模型名、provider/id 全名、大小写不敏感；无匹配给提示", () => {
    const { container, input, opts } = openMenu();
    expect(opts()).toHaveLength(3);

    fireEvent.change(input, { target: { value: "opus" } }); // 按模型名
    expect(opts()).toHaveLength(1);
    expect(opts()[0]).toHaveTextContent("anthropic/claude-opus-4-6");

    fireEvent.change(input, { target: { value: "OPENAI/" } }); // 按 provider 全名，大小写不敏感
    expect(opts()).toHaveLength(1);
    expect(opts()[0]).toHaveTextContent("openai/gpt-5.2");

    fireEvent.change(input, { target: { value: "不存在的模型" } });
    expect(opts()).toHaveLength(0);
    expect(screen.getByText("无匹配模型")).toBeInTheDocument();
    expect(container).toHaveTextContent("共 3 项");
  });

  test("键盘 ↑↓ 循环移动高亮、Enter 确认：onPick + thinking 联动 + 菜单收起 + 最近使用落盘", () => {
    const { input, opts, p } = openMenu();
    expect(opts()[0]).toHaveClass("active"); // 打开即高亮第一项

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(opts()[1]).toHaveClass("active"); // ↓ 到第二项
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(opts()[0]).toHaveClass("active"); // ↑ 回第一项
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(opts()[2]).toHaveClass("active"); // 循环：绕到最后一项 openai/gpt-5.2

    fireEvent.keyDown(input, { key: "Enter" });
    expect(p.setModelRef).toHaveBeenCalledWith("openai/gpt-5.2");
    expect(p.setThinking).toHaveBeenCalledWith("high"); // gpt-5.2 levels=["high"]
    expect(screen.queryByRole("listbox")).toBeNull(); // 选中即收起菜单
    expect(JSON.parse(localStorage.getItem("pi:recentModels") ?? "[]")).toContain("openai/gpt-5.2");
  });

  test("Esc 关闭菜单且不触发选择", () => {
    const { input, p } = openMenu();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(p.setModelRef).not.toHaveBeenCalled();
  });
});

test("有待答时禁用输入、Enter 和插话，仍可停止；全部收卡后恢复草稿和发送", () => {
  const props = { ...baseProps(), busy: true, message: "草稿", ticket: { id: "t", stage: "picked", updatedAt: "" } as ComposerProps["ticket"] };
  const { rerender } = render(<Composer {...props} askCount={2} />);
  const input = screen.getByRole("textbox");
  expect(input).toBeDisabled();
  expect(input).toHaveAttribute("placeholder", "有 2 项待确认——先处理上方卡片");
  expect(screen.getByLabelText("插话排队")).toBeDisabled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(props.send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("停止"));
  expect(props.stop).toHaveBeenCalledOnce();
  rerender(<Composer {...props} askCount={0} />);
  expect(input).toBeEnabled();
  expect(input).toHaveValue("草稿");
  fireEvent.click(screen.getByLabelText("插话排队"));
  expect(props.send).toHaveBeenCalledOnce();
});
