// U2/U3 组件渲染测试：ProcessCard 基座 + TokenCapsules 胶囊条
// ProcessCard：① 标题/meta/right 渲染 ② 默认折叠（无 open 属性）③ 受控开合回调
// TokenCapsules：① usage 未到 → 骨架「—」防跳变 ② 数值/占比渲染 ③ >80% danger 档位
import { describe, test, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ProcessCard } from "./ProcessCard";
import { TokenCapsules } from "./chat/TokenCapsules";

describe("ProcessCard（U2 统一过程卡基座）", () => {
  test("tone 图标块 + 标题 + meta + 右侧插槽渲染；默认折叠无 open", () => {
    const { container } = render(
      <ProcessCard tone="info" title="工具 read_file" meta="刚刚" right={<span>3 条</span>}><pre>正文</pre></ProcessCard>,
    );
    expect(screen.getByText("工具 read_file")).toBeInTheDocument();
    expect(screen.getByText("刚刚")).toBeInTheDocument();
    expect(screen.getByText("3 条")).toBeInTheDocument();
    const d = container.querySelector("details.pcard.pcard-info")!;
    expect(d.hasAttribute("open")).toBe(false); // 折叠弱化态（opacity 由 CSS 接管）
  });

  test("defaultOpen 展开正文；受控 open + onToggle 回调", () => {
    const onToggle = vi.fn();
    const { container } = render(
      <ProcessCard tone="success" title="产物" defaultOpen onToggle={onToggle}><pre>全文</pre></ProcessCard>,
    );
    expect(container.querySelector("details")!.hasAttribute("open")).toBe(true);
    expect(screen.getByText("全文")).toBeInTheDocument();
    fireEvent.click(container.querySelector("summary")!); // 原生 details：点击 summary 触发 toggle 事件
    expect(onToggle).toHaveBeenCalled();
  });
});

describe("TokenCapsules（U3 上下文胶囊条）", () => {
  test("stats 未到：输入/占用骨架「—」防跳变；缓存率无数据 → 胶囊隐藏不显「—」", () => {
    const { container } = render(<TokenCapsules usage={null} />);
    const caps = screen.getByRole("status");
    expect(caps.textContent).toContain("输入");
    expect(container.querySelector(".tok-cache")).toBeNull(); // BATCH-EXEC 1.3：无数据不渲染胶囊，不留「—」占位
    expect(caps.querySelectorAll(".tok-skel").length).toBe(2); // 输入值 + 占用值占位
  });

  test("数值渲染：tokens 格式化 / 占用%细进度条宽度", () => {
    render(<TokenCapsules usage={{ tokens: 150_000, contextWindow: 1_000_000, percent: 15 }} />);
    const caps = screen.getByRole("status");
    expect(caps.textContent).toContain("150.0k");
    expect(caps.textContent).toContain("15%");
    const fill = caps.querySelector<HTMLElement>(".tok-track i")!;
    expect(fill.style.width).toBe("15%");
  });

  test(">80% 转 danger 档位；缓存率 <90% 转 danger-soft", () => {
    const { container } = render(<TokenCapsules usage={{ tokens: 850_000, contextWindow: 1_000_000, percent: 85 }} />);
    expect(container.querySelector(".tok-bar.danger")).not.toBeNull();
    const { container: c2 } = render(<TokenCapsules usage={{ tokens: 10, contextWindow: 100, percent: 10, cachePercent: 72 }} />);
    expect(c2.querySelector(".tok-cache.bad")).not.toBeNull();
    expect(c2.textContent).toContain("72%");
  });

  test("缓存率点亮：cachePercent 有值渲染整数百分比（/context 回传后生效）", () => {
    const { container } = render(<TokenCapsules usage={{ tokens: 10, contextWindow: 100, percent: 10, cachePercent: 96.4 }} />);
    expect(container.querySelector(".tok-cache")).not.toBeNull();
    expect(container.querySelector(".tok-cache.bad")).toBeNull();
    expect(container.textContent).toContain("96%");
  });

  test("旧后端/无 usage：cachePercent 缺失 → 缓存胶囊不渲染（无「—」占位）", () => {
    const { container } = render(<TokenCapsules usage={{ tokens: 10, contextWindow: 100, percent: 10 }} />);
    expect(container.querySelector(".tok-cache")).toBeNull();
    expect(container.textContent).not.toContain("缓存");
  });
});
