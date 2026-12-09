// Toasts.test.tsx — vitest 组件测试（PLAN-v12 E 组 b）：右下通知堆叠
// 覆盖行为：① notify 分级样式（info/warn/error 各自的 class）② info/warn 3s / error 30s 自动消失（fake timers；U2 视觉对齐 3s）
// ③ error 点击展开=保留（自动消失暂停），收起后重新计 30s；附 × 立即关闭与 action 按钮执行后关闭
// 挂载方式：真实 useToasts() hook + 真实 <Toasts/> 组件（不注入伪造 state），api 无涉——纯本地状态。
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { useEffect } from "react";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { useToasts, Toasts } from "./Toasts";

type ToastApi = ReturnType<typeof useToasts>;

function Host({ apiRef }: { apiRef: { current: ToastApi | null } }) {
  const t = useToasts();
  useEffect(() => { apiRef.current = t; }); // 渲染后把 hook API 递给测试驱动
  return <Toasts toasts={t.toasts} dismiss={t.dismiss} toggle={t.toggle} />;
}

function setup() {
  const apiRef: { current: ToastApi | null } = { current: null };
  render(<Host apiRef={apiRef} />);
  return apiRef.current!;
}

const notify = (api: ToastApi, text: string, level: Parameters<ToastApi["notify"]>[1] = "info") =>
  act(() => { api.notify(text, level); });

const toast = (cls: string) => document.querySelector(`.toast.${cls}`) as HTMLElement | null;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); }); // DOM cleanup 由 setup.ts 兜底

describe("Toasts", () => {
  test("notify 分级样式：info / warn / error 各自携带对应 class 与文本", () => {
    const api = setup();
    notify(api, "已保存", "info");
    notify(api, "连接不稳", "warn");
    notify(api, "发布失败", "error");
    expect(toast("info")).toHaveTextContent("已保存");
    expect(toast("warn")).toHaveTextContent("连接不稳");
    expect(toast("error")).toHaveTextContent("发布失败");
  });

  test("info 3s 自动消失：2999ms 还在，3000ms 消失（U2 对齐）", () => {
    const api = setup();
    notify(api, "已保存", "info");
    act(() => { vi.advanceTimersByTime(2999); });
    expect(toast("info")).not.toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(toast("info")).toBeNull();
  });

  test("error 30s 自动消失：3s（info 的档位）时仍在，30s 消失", () => {
    const api = setup();
    notify(api, "发布失败", "error");
    act(() => { vi.advanceTimersByTime(3000); });
    expect(toast("error")).not.toBeNull(); // error 不吃 3s 档
    act(() => { vi.advanceTimersByTime(27000); }); // 累计 30s
    expect(toast("error")).toBeNull();
  });

  test("error 点击展开=保留：展开期间不消失；收起后重新计 30s", () => {
    const api = setup();
    notify(api, "发布失败", "error");
    const el = toast("error")!;
    fireEvent.click(el); // 展开
    expect(toast("error")).toHaveClass("expanded");
    act(() => { vi.advanceTimersByTime(35000); }); // 远超 30s——展开期间定时器暂停
    expect(toast("error")).not.toBeNull();

    fireEvent.click(toast("error")!); // 收起
    expect(toast("error")).not.toHaveClass("expanded");
    act(() => { vi.advanceTimersByTime(29999); }); // 收起那一刻重新起 30s
    expect(toast("error")).not.toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(toast("error")).toBeNull();
  });

  test("× 立即关闭；action 按钮执行动作并顺带关闭", () => {
    const api = setup();
    const run = vi.fn();
    act(() => { api.notify("发布失败", "error", { label: "重试", run }); });
    fireEvent.click(screen.getByText("重试"));
    expect(run).toHaveBeenCalledTimes(1);
    expect(toast("error")).toBeNull(); // action.run 后自动 dismiss

    notify(api, "已保存", "info");
    fireEvent.click(screen.getByLabelText("关闭"));
    expect(toast("info")).toBeNull();
  });
});
