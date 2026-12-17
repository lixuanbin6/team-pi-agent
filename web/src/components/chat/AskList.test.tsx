import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";

// 草稿/折叠态已持久化 localStorage：每用例干净起点，防跨用例残留
beforeEach(() => localStorage.clear());
import { readFileSync } from "node:fs";
import type { AskItem } from "./useAskFeed";
import { AskList } from "./AskList";

// Vitest 默认将 CSS 导入替换为空模块，直接挂载实际样式（排除网络字体）。
const styles = readFileSync(`${import.meta.dirname}/../../style.css`, "utf8").replace(/@import[^;]*;/g, "");
const items = ["甲", "乙"].map(id => ({ id, recordId: id, question: `问题${id}`, options: [] }));
function dock(askItems: AskItem[] = items) {
  const feed = { askItems, proposals: [], reload: vi.fn(), dismiss: vi.fn() };
  return <AskList feed={feed} onRegenerate={vi.fn()} />;
}

test("Dock 浮层在相对锚点底部居中、限宽限高且纵向滚动", () => {
  render(<><style>{styles}</style>{dock()}</>);
  const list = screen.getByRole("region", { name: "待确认卡片" });
  expect(getComputedStyle(list.parentElement!).position).toBe("relative");
  const css = getComputedStyle(list);
  expect(css.position).toBe("absolute");
  expect(css.bottom).toMatch(/^0(px)?$/);
  expect(css.zIndex).toBe("20");
  expect(css.maxWidth).toBe("860px");
  expect(css.marginLeft).toBe("auto");
  expect(css.marginRight).toBe("auto");
  expect(css.maxHeight).toBe(`calc(${window.innerHeight}px - 160px)`);
  expect(css.overflowY).toBe("auto");
});

test("收起整组只留数量条，列表变动后可展开并按记录保留草稿", () => {
  const { rerender } = render(dock());
  fireEvent.change(screen.getAllByRole("textbox")[1], { target: { value: "草稿乙" } });
  fireEvent.click(screen.getAllByRole("button", { name: "收起" })[0]);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByRole("button", { name: /2 项.*展开/ })).toBeVisible();
  rerender(dock([items[1]]));
  fireEvent.click(screen.getByRole("button", { name: /1 项.*展开/ }));
  expect(screen.getByRole("textbox")).toHaveValue("草稿乙");
  rerender(dock([]));
  expect(screen.queryByRole("region")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

test("卡内选项整行可点，单选圆标、多选方标，选中后强调", () => {
  const askItems = [
    { ...items[0], options: ["单选"] },
    { ...items[1], options: ["多选"], multiSelect: true },
  ];
  render(<><style>{styles}</style>{dock(askItems)}</>);
  const single = screen.getByRole("button", { name: "单选" });
  const multi = screen.getByRole("button", { name: "多选" });
  expect(getComputedStyle(single).width).toBe("100%");
  expect(getComputedStyle(single.firstElementChild!).borderRadius).toBe("50%");
  expect(getComputedStyle(multi.firstElementChild!).borderRadius).toBe("3px");
  fireEvent.click(multi);
  expect(multi).toHaveAttribute("aria-pressed", "true");
});

test("记录先到、选项后到：空题不预选其他，已填写的自由答案不丢", () => {
  const { rerender } = render(dock());
  fireEvent.change(screen.getAllByRole("textbox")[1], { target: { value: "乙的草稿" } });
  rerender(dock(items.map(item => ({ ...item, options: ["继续"] }))));
  expect(screen.getAllByRole("textbox")).toHaveLength(1);
  expect(screen.getByRole("textbox")).toHaveValue("乙的草稿");
  expect(screen.getAllByText("提交")[0]).toBeDisabled();
});

// ---------- 2026-12-17 AskDock 一次到位改造：QuickBar / 折叠持久化 / 回执留痕 ----------
import { readFileSync as _rf } from "node:fs";

test("折叠态·单问带预设选项 → QuickBar 内嵌 chip：点选即选、✓ 提交走决策答案接口", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}) }) as unknown as Response));
  localStorage.setItem("team-pi:ask-dock-expanded", "0"); // 折叠态
  const feed = {
    askItems: [{ id: "a1", recordId: "dc-qb", question: "类名用哪个？", options: ["A 名", "B 名"] }] as AskItem[],
    proposals: [], reload: vi.fn(), dismiss: vi.fn(),
  };
  const onRegenerate = vi.fn();
  render(<><style>{styles}</style><AskList feed={feed as any} sessionKey="TKT-QB:developer" onRegenerate={onRegenerate} /></>);
  const quick = screen.getByTestId("ask-quickbar");
  expect(quick).toBeTruthy();
  const chipA = screen.getByRole("button", { name: "A 名" });
  const submitBtn = screen.getByRole("button", { name: "提交回答" });
  expect(submitBtn).toBeDisabled(); // 未选不可提交
  fireEvent.click(chipA);
  fireEvent.click(submitBtn);
  // 提交按钮点亮后点击走决策答案 API（api mock 由全局 setup 提供 /decisions/:id/answers）
  await vi.waitFor(() => expect(feed.dismiss).toHaveBeenCalledWith("a1"));
  localStorage.removeItem("team-pi:ask-dock-expanded");
});

test("多卡/提案折叠态 → 计数便签（N 项待确认），不内嵌选项", () => {
  localStorage.setItem("team-pi:ask-dock-expanded", "0");
  const feed = {
    askItems: [
      { id: "a1", recordId: "dc-1", question: "问题一？", options: ["A", "B"] },
      { id: "a2", recordId: "dc-2", question: "问题二？", options: [] },
    ] as AskItem[],
    proposals: [], reload: vi.fn(), dismiss: vi.fn(),
  };
  render(<><style>{styles}</style><AskList feed={feed as any} sessionKey="TKT-QB2:developer" onRegenerate={vi.fn()} /></>);
  expect(screen.getByRole("button", { name: /2 项待确认/ })).toBeTruthy();
  expect(screen.queryByTestId("ask-quickbar")).toBeNull();
  localStorage.removeItem("team-pi:ask-dock-expanded");
});

test("展开/折叠状态持久化 localStorage（刷新恢复）", () => {
  localStorage.setItem("team-pi:ask-dock-expanded", "0");
  const feed = { askItems: items, proposals: [], reload: vi.fn(), dismiss: vi.fn() };
  render(<><style>{styles}</style><AskList feed={feed as any} sessionKey="TKT-P:developer" onRegenerate={vi.fn()} /></>);
  expect(screen.queryByRole("region", { name: "待确认卡片" })).toBeNull(); // 折叠
  fireEvent.click(screen.getByRole("button", { name: /2 项待确认/ }));
  expect(screen.getByRole("region", { name: "待确认卡片" })).toBeTruthy(); // 展开
  expect(localStorage.getItem("team-pi:ask-dock-expanded")).toBe("1");
  localStorage.removeItem("team-pi:ask-dock-expanded");
});

test("回执留痕：提交成功后显示已答回执条（✓ 答案 + 时间），点开回看完整问答", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}) }) as unknown as Response));
  const feed = {
    askItems: [{ id: "a1", recordId: "dc-r", question: "部署到哪个环境？", options: ["staging", "prod"] }] as AskItem[],
    proposals: [], reload: vi.fn(), dismiss: vi.fn(),
  };
  const { rerender } = render(<><style>{styles}</style><AskList feed={feed as any} sessionKey="TKT-R:developer" onRegenerate={vi.fn()} /></>);
  fireEvent.click(screen.getByRole("button", { name: "staging" }));
  fireEvent.click(screen.getByText("提交"));
  await vi.waitFor(() => expect(feed.dismiss).toHaveBeenCalledWith("a1"));
  // feed 为静态对象（本用例不 rerender）：回执在 dismiss 时已写入会话内存。
  // 直接重渲染空列表验证回执条存活（等价于卡片消失后的 dock 状态）。
  rerender(<><style>{styles}</style><AskList feed={{ ...feed, askItems: [] } as any} sessionKey="TKT-R:developer" onRegenerate={vi.fn()} /></>);
  const receipt = await screen.findByRole("button", { name: /staging/ });
  expect(receipt).toBeTruthy();
  fireEvent.click(receipt); // 展开回看
  expect(screen.getByText("部署到哪个环境？")).toBeTruthy();
});

test("回执条不常驻：6 秒展示窗口后自动消失", async () => {
  vi.useFakeTimers();
  try {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}) }) as unknown as Response));
    const feed = {
      askItems: [{ id: "a1", recordId: "dc-ttl", question: "部署到哪个环境？", options: ["staging", "prod"] }] as AskItem[],
      proposals: [], reload: vi.fn(), dismiss: vi.fn(),
    };
    const { rerender } = render(<><style>{styles}</style><AskList feed={feed as any} sessionKey="TKT-TTL:developer" onRegenerate={vi.fn()} /></>);
    fireEvent.click(screen.getByRole("button", { name: "staging" }));
    fireEvent.click(screen.getByText("提交"));
    // 提交是异步的：推进微任务让 api() 完成并写入回执
    await vi.advanceTimersByTimeAsync(100);
    rerender(<><style>{styles}</style><AskList feed={{ ...feed, askItems: [] } as any} sessionKey="TKT-TTL:developer" onRegenerate={vi.fn()} /></>);
    // fake timers 下 findBy* 内部轮询会停摆：回执写入（微任务已推进）后 rerender 同步渲染，直接同步断言
    expect(screen.getByRole("button", { name: /staging/ })).toBeTruthy(); // 窗口内可见
    await vi.advanceTimersByTimeAsync(6000);
    rerender(<><style>{styles}</style><AskList feed={{ ...feed, askItems: [] } as any} sessionKey="TKT-TTL:developer" onRegenerate={vi.fn()} /></>);
    expect(screen.queryByRole("button", { name: /staging/ })).toBeNull(); // 窗口外消失
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test("草稿持久化：卸载重挂（等价刷新）后自由答案不丢", async () => {
  localStorage.clear();
  const feed = {
    askItems: [{ id: "a1", recordId: "dc-dp", question: "部署到哪个环境？", options: [] }] as AskItem[],
    proposals: [], reload: vi.fn(), dismiss: vi.fn(),
  };
  const ui = (askItems: AskItem[]) => <><style>{styles}</style><AskList feed={{ ...feed, askItems } as any} sessionKey="TKT-DP:developer" onRegenerate={vi.fn()} /></>;
  const first = render(ui(feed.askItems));
  // 无选项题默认「其他」自由输入
  const box = first.container.querySelector("textarea") as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "先发 staging 观察半小时" } });
  first.unmount();
  // 重挂（等价刷新/重开浏览器）：同一 sessionKey 下草稿从 localStorage 恢复
  render(ui(feed.askItems));
  const restored = document.querySelector("textarea") as HTMLTextAreaElement;
  expect(restored.value).toBe("先发 staging 观察半小时");
  localStorage.clear();
});
