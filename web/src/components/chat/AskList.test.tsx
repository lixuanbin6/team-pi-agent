import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { AskList } from "./AskList";

const items = ["甲", "乙"].map(id => ({ id, recordId: id, question: `问题${id}`, options: [] }));
function dock(askItems = items) {
  const feed = { askItems, proposals: [], reload: vi.fn(), dismiss: vi.fn() };
  return <AskList feed={feed} onRegenerate={vi.fn()} />;
}

test("Dock 浮层在相对锚点底部居中、限宽限高且纵向滚动", () => {
  // Vitest 默认将 CSS 导入替换为空模块，直接挂载实际样式（排除网络字体）。
  const styles = readFileSync(`${import.meta.dirname}/../../style.css`, "utf8");
  render(<><style>{styles.replace(/@import[^;]*;/g, "")}</style>{dock()}</>);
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
