// 卡片交互与批准清单，真实请求在 AskPages.test.tsx 验证。
import { describe, test, expect, vi } from "vitest";
import { act, render, screen, fireEvent } from "@testing-library/react";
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

  test("单选整行显示说明，点选只改草稿，提交仅发送最后的 label", () => {
    const p = baseProps({ ask: { ...baseProps().ask, options: [{ label: "创建", description: "立即执行" }, "暂缓"] } });
    render(<AskCard {...p} />);
    const submit = screen.getByRole("button", { name: "提交" });
    expect(submit).toBeDisabled();
    const create = screen.getByRole("button", { name: /创建.*立即执行/ });
    fireEvent.click(screen.getByText("立即执行"));
    expect(create).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByText("暂缓"));
    expect(create).toHaveAttribute("aria-pressed", "false");
    expect(p.onAnswer).not.toHaveBeenCalled();
    fireEvent.click(submit);
    expect(p.onAnswer).toHaveBeenCalledWith("暂缓");
  });

  test("其他与常规选项互斥，空白不可提交，切回保留原文", () => {
    const p = baseProps();
    render(<AskCard {...p} />);
    const option = screen.getByRole("button", { name: "确认创建" });
    const other = screen.getByRole("button", { name: "其他…" });
    fireEvent.click(option);
    fireEvent.click(other);
    expect(option).toHaveAttribute("aria-pressed", "false");
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "  " } });
    expect(screen.getByText("提交")).toBeDisabled();
    fireEvent.change(input, { target: { value: " 标题改成 A " } });
    fireEvent.click(option);
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(other);
    expect(screen.getByRole("textbox")).toHaveValue(" 标题改成 A ");
    fireEvent.click(screen.getByText("提交"));
    expect(p.onAnswer).toHaveBeenCalledWith("标题改成 A");
  });

  test("每题独立：多选可反选，切换其他后恢复选择，所有题答完才可提交", () => {
    const p = baseProps({ questions: [
      { question: "覆盖平台", options: ["Web", "App"], multiSelect: true },
      { question: "范围", options: ["全部"] },
    ] });
    render(<AskCard {...p} />);
    const [other1, other2] = screen.getAllByText("其他…");
    const web = screen.getByRole("button", { name: "Web" });
    const app = screen.getByRole("button", { name: "App" });
    fireEvent.click(web);
    fireEvent.click(app);
    fireEvent.click(app);
    expect(app).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(other1);
    expect(web).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(app);
    expect(web).toHaveAttribute("aria-pressed", "true");
    expect(app).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("提交")).toBeDisabled();
    fireEvent.click(other2);
    // 多题卡新增 per-question 备注（textbox 多个）：自由文本按 aria-label 定位
    fireEvent.change(screen.getByLabelText("范围 自定义答案"), { target: { value: "仅首页" } });
    fireEvent.click(screen.getByText("提交"));
    expect(p.onAnswer).toHaveBeenCalledWith("Q1·覆盖平台：Web、App\nQ2·范围：仅首页");
  });

  test("头部署名，底部收起、取消和提交；取消不直接移除卡片", () => {
    const p = baseProps({ agentName: "开发者", onCancel: vi.fn(), onCollapse: vi.fn() });
    render(<AskCard {...p} />);
    expect(screen.getByText(/开发者/).closest("header")).toBeTruthy();
    const footer = screen.getByText("提交").closest("footer");
    expect(footer).toHaveTextContent(/收起.*取消.*提交/);
    fireEvent.click(screen.getByText("取消"));
    expect(p.onCancel).toHaveBeenCalledOnce();
    expect(p.onDismiss).not.toHaveBeenCalled();
  });

  test("⑤已取消记录：只读徽标、选项与输入禁用", () => {
    render(<AskCard {...baseProps({ ask: { ...baseProps().ask, cancelled: true } })} />);
    expect(screen.getByText("已取消")).toBeTruthy();
    const opt = screen.getByRole("button", { name: "确认创建" }) as HTMLButtonElement;
    expect(opt.disabled).toBe(true);
    expect(screen.queryByPlaceholderText("自定义答案…")).toBeNull();
  });

  test("⑤b 批准清单态（recordId+detail.items）：输入行不渲染（答案≠授权）", () => {
    render(<AskCard {...baseProps({
      ask: { ...baseProps().ask },
      onApprove: vi.fn(),
      detail: { id: "dc-7", state: "pending", approved: false, items: [{ itemId: "it-1", kind: "yunxiao.create", title: "父任务", status: "pending" }] },
    })} />);
    expect(screen.getByText(/批准(清单|创建|流转)/)).toBeTruthy();
    expect(screen.queryByPlaceholderText("自定义答案…")).toBeNull();
  });

  test("⑤c 反向钉：approved 缺省 + expired 仍隐藏批准区块与输入行", () => {
    render(<AskCard {...baseProps({
      ask: { ...baseProps().ask, expired: true },
      detail: { id: "dc-8", state: "expired", approved: false, items: [{ itemId: "it-1", kind: "yunxiao.create", title: "父任务", status: "pending" }] },
    })} />);
    expect(screen.queryByText(/批准(清单|创建|流转)/)).toBeNull();
  });

  test("⑥多问 props 渲染多题", () => {
    render(<AskCard {...baseProps({ questions: [{ question: "Q1 拆分粒度" }, { question: "Q2 标题" }] })} />);
    expect(screen.getByText("Q1 拆分粒度")).toBeTruthy();
    expect(screen.getByText("Q2 标题")).toBeTruthy();
  });

  // ---- 阶段三·任务 3：批准清单入口（detail 由页面拉详情传入，组件不发请求）----
  const batchDetail = {
    id: "dc-7",
    state: "pending",
    approved: false,
    items: [
      { itemId: "it-1", kind: "yunxiao.create", title: "父任务：阶段三验收", status: "pending" },
      { itemId: "it-2", kind: "yunxiao.create", title: "子任务 A", status: "pending" },
    ],
  };

  test("⑦recordId+items 非空：渲染批准清单（逐项 title）+按钮，回调带 pending itemIds", () => {
    const onApprove = vi.fn();
    render(<AskCard {...baseProps({ detail: batchDetail, onApprove })} />);
    expect(screen.getByText(/批准(清单|创建|流转)/)).toBeTruthy();
    expect(screen.getByText("父任务：阶段三验收")).toBeTruthy();
    expect(screen.getByText("子任务 A")).toBeTruthy();
    fireEvent.click(screen.getByText(/批准(清单|创建|流转)/));
    expect(onApprove).toHaveBeenCalledWith(["it-1", "it-2"]);
  });

  test("⑧已批准（approval 存在）：显示「已批准，执行中」态，不重复显示批准按钮", () => {
    render(<AskCard {...baseProps({ detail: { ...batchDetail, approved: true } })} />);
    expect(screen.getByText("已批准，执行中")).toBeTruthy();
    expect(screen.queryByText(/批准(清单|创建|流转)/)).toBeNull();
  });

  test("⑨cancelled 记录：不渲染批准区块（连清单一起隐藏）", () => {
    render(<AskCard {...baseProps({ ask: { ...baseProps().ask, cancelled: true }, detail: batchDetail })} />);
    expect(screen.queryByText(/批准(清单|创建|流转)/)).toBeNull();
    expect(screen.queryByText("父任务：阶段三验收")).toBeNull();
  });

  test("⑩approveError 透传显示后端原因文案", () => {
    render(<AskCard {...baseProps({ detail: batchDetail, approveError: "批准被拒：操作者不在该工作区批准名单、账号已删除，或清单非法（名单默认空=禁止批准）" })} />);
    expect(screen.getByText(/批准被拒：操作者不在该工作区批准名单/)).toBeTruthy();
  });

  test("⑪终态记录（state=done/failed）：不渲染批准区块", () => {
    render(<AskCard {...baseProps({ detail: { ...batchDetail, state: "done" } })} />);
    expect(screen.queryByText(/批准(清单|创建|流转)/)).toBeNull();
    const onApprove = vi.fn();
    render(<AskCard {...baseProps({ detail: { ...batchDetail, state: "failed" }, onApprove })} />);
    expect(screen.queryByText(/批准(清单|创建|流转)/)).toBeNull();
  });

  test("⑫items 为空/缺 detail：不渲染批准区块（普通提问不受影响）", () => {
    const { unmount } = render(<AskCard {...baseProps({ detail: { ...batchDetail, items: [] } })} />);
    expect(screen.queryByText(/批准(清单|创建|流转)/)).toBeNull();
    unmount();
    render(<AskCard {...baseProps()} />);
    expect(screen.getByText("确认创建")).toBeTruthy();
  });

  // ---- 修复循环第 1 轮·裁决①：ask 期限（桥窗）与批准执行窗（30min）是两个时钟——
  // 批准后批次耗时超过 ask 期限时，批准态不得随 expired 消失，倒计时同批豁免；
  // readOnly 闸（cancelled/expired）仍生效于选项/输入 ----
  test("⑬已批准+state=expired：批准区块仍在、无倒计时、选项/输入仍不可用", () => {
    render(<AskCard {...baseProps({
      ask: { ...baseProps().ask, expired: true, expiresAt: Date.now() - 1000 },
      detail: { ...batchDetail, approved: true, state: "expired" },
    })} />);
    expect(screen.getByText("已批准，执行中")).toBeTruthy();
    expect(screen.queryByText(/自动拒绝/)).toBeNull();
    expect(screen.queryByPlaceholderText("自定义答案…")).toBeNull(); // 只读闸仍生效于输入
    expect(screen.queryByText("确认创建")).toBeNull(); // 只读闸仍生效于选项
  });

  test("⑭已批准+未过期：不渲染「剩 Xs 自动拒绝」倒计时（与已批准，执行中同卡矛盾）", () => {
    render(<AskCard {...baseProps({
      ask: { ...baseProps().ask, expiresAt: Date.now() + 60_000 },
      detail: { ...batchDetail, approved: true, state: "executing" },
    })} />);
    expect(screen.getByText("已批准，执行中")).toBeTruthy();
    expect(screen.queryByText(/自动拒绝/)).toBeNull();
  });
});

describe("AskCard GitLab 合并明细", () => {
  const gitlabItem = {
    itemId: "it-1", kind: "gitlab.merge_request", title: "feat → main", status: "pending",
    payloadHint: { source: "feat", target: "main", files: ["src/a.ts", "src/b.ts"], filesTotal: 2, commits: ["abc123 commit a", "def456 commit b"] },
  };
  function withDetail(items: any[], detailState = "pending"): AskCardProps {
    const p = baseProps({ ask: { ...baseProps().ask, question: "合并提案待批准", options: [] } });
    return { ...p, detail: { id: "dc-7", state: detailState, approved: detailState === "done" || detailState === "failed", items } };
  }

  test("⑫结构化明细：source→target/提交数/文件折叠区", () => {
    render(<AskCard {...withDetail([gitlabItem])} />);
    expect(screen.getByText("[source] feat → [target] main")).toBeTruthy();
    expect(screen.getByText("提交 2")).toBeTruthy();
    expect(screen.getByText(/变更文件 2/)).toBeTruthy();
  });

  test("⑬done 终态（真实时序）：MR 链接 + 已合并 note 在终态卡上可见、批准按钮消失", () => {
    const item = { ...gitlabItem, status: "done", externalRef: "https://git.meiguanjia.net/gitlab/smoke/repo/-/merge_requests/7", note: "已合并" };
    render(<AskCard {...withDetail([item], "done")} />);
    const link = screen.getByRole("link");
    expect(link.getAttribute("href")).toContain("merge_requests/7");
    expect(screen.getByText("已合并")).toBeTruthy();
    expect(screen.queryByText(/批准(清单|创建|流转)/)).toBeNull();
    expect(screen.getByText("已批准，执行中")).toBeTruthy();
  });

  test("⑭failed 终态（真实时序）：note 原因上卡", () => {
    const item = { ...gitlabItem, status: "failed", note: "GitLab HTTP 403: forbidden" };
    render(<AskCard {...withDetail([item], "failed")} />);
    expect(screen.getByText("GitLab HTTP 403: forbidden")).toBeTruthy();
    expect(screen.queryByText(/批准(清单|创建|流转)/)).toBeNull();
  });

  test("⑮非 gitlab kind 不渲染明细区块；旧记录无 payloadHint 不崩", () => {
    render(<AskCard {...withDetail([{ itemId: "it-2", kind: "yunxiao.create", title: "创建工单", status: "pending" }])} />);
    expect(screen.queryByText(/变更文件/)).toBeNull();
    expect(screen.getByText("创建工单")).toBeTruthy();
    const old = { itemId: "it-3", kind: "gitlab.merge_request", title: "旧记录", status: "pending" };
    render(<AskCard {...withDetail([old])} />);
    expect(screen.getByText("旧记录")).toBeTruthy();
  });
});

test("stale 保留问题，仅可关闭或回填原文，不能作答、取消或批准", () => {
  const p = baseProps({ onCancel: vi.fn(), onApprove: vi.fn(), onRegenerate: vi.fn(),
    ask: { ...baseProps().ask, stale: true } });
  render(<AskCard {...p} />);
  expect(screen.getByText(p.ask.question)).toBeVisible();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByText("确认创建")).toBeNull();
  expect(screen.getAllByRole("button")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "重新发起" }));
  expect(p.onRegenerate).toHaveBeenCalledWith(p.ask.question);
  expect(p.onAnswer).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  expect(p.onDismiss).toHaveBeenCalledTimes(1);
});

test("提交未成功收卡前保留输入以便重试", () => {
  render(<AskCard {...baseProps()} />);
  fireEvent.click(screen.getByText("其他…"));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "暂缓" } });
  fireEvent.click(screen.getByText("提交"));
  expect(input).toHaveValue("暂缓");
});

test("批准清单进入终态后也不出现问题的自由作答框", () => {
  render(<AskCard {...baseProps({ ask: { ...baseProps().ask, options: [] }, detail: {
    id: "dc-7", state: "done", approved: true, items: [{ itemId: "i1", kind: "yunxiao.create", title: "父任务", status: "done" }],
  } })} />);
  expect(screen.queryByRole("textbox")).toBeNull();
});

test("旧工具闸显式带 expiresAt 的卡片继续独立更新倒计时", async () => {
  vi.useFakeTimers();
  try {
    render(<AskCard {...baseProps({ ask: { id: "gate", question: "是否继续", options: [], expiresAt: Date.now() + 5000 } })} />);
    expect(screen.getByText(/剩 5s/)).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText(/剩 4s/)).toBeVisible();
  } finally { vi.useRealTimers(); }
});
