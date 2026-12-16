import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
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
