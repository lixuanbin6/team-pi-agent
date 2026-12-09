// DeployedSummary.test.tsx — FE-BE P3：deployed 确认后关联票状态汇总弹窗
// ① 汇总行渲染（阶段/verdict/契约打标） ② contractStale 徽标在场 ③ 空列表降级
import { describe, test, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { DeployedSummaryModal } from "./DeployedSummary";
import type { RelatedSummary } from "../model";

const summary: RelatedSummary[] = [
  { id: "HLKCRM-5002", alias: "触屏看板认领", project: "hlk-touch-fe", stage: "developing", contractStale: true, verdict: "FAIL" },
  { id: "HLKCRM-5003", alias: "小程序看板", project: "mini-program-fe", stage: "done", verdict: "PASS" },
];

describe("DeployedSummaryModal（关联票状态汇总）", () => {
  test("逐行渲染阶段中文/项目/审查结论；contractStale 显「⚠️ 契约已更新」", () => {
    render(<DeployedSummaryModal id="HLKCRM-5001" summary={summary} onClose={vi.fn()} />);
    expect(screen.getByText("HLKCRM-5001 已部署 · 关联票状态汇总（软提示）")).toBeInTheDocument();
    expect(screen.getByText("HLKCRM-5002", { selector: ".relsum-id" })).toBeInTheDocument();
    expect(screen.getByText("· 触屏看板认领")).toBeInTheDocument();
    expect(screen.getByText("开发中")).toBeInTheDocument();
    expect(screen.getByText("审查通过")).toBeInTheDocument();
    expect(screen.getByText("⚠️ 契约已更新")).toBeInTheDocument();
    expect(screen.getByText("FAIL")).toBeInTheDocument();
    expect(screen.getByText("PASS")).toBeInTheDocument();
  });

  test("空列表降级；关闭按钮触发 onClose", () => {
    const onClose = vi.fn();
    const { rerender } = render(<DeployedSummaryModal id="X" summary={[]} onClose={onClose} />);
    expect(screen.getByText("无关联票")).toBeInTheDocument();
    rerender(<DeployedSummaryModal id="X" summary={summary} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "知道了" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
