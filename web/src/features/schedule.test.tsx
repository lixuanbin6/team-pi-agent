// schedule.test.tsx — 设置中心分区页结构对齐：① 无任务 → .set-empty 空状态卡（带新建引导）
// ② 新建表单走 .set-field 上置标签（原只有 placeholder）。网络层桩：mock ../api + ../ui。
// 视觉紧凑化批次：③ 页头 .set-head（标题+统计 hint+右侧主操作）替代 create-bar/三大统计卡 ④ 行内动作横排（plink/danger-btn）⑤ prompt 两行截断可展开 ⑥ 空值不渲染占位
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { Schedule } from "./schedule";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args), base: "/api", authHeaders: () => ({}) }));

const uiConfirmMock = vi.fn();
vi.mock("../ui", () => ({ uiConfirm: (...a: unknown[]) => uiConfirmMock(...a), uiPrompt: vi.fn(), uiPick: vi.fn() }));

beforeEach(() => {
  apiMock.mockReset();
  apiMock.mockImplementation((path: string) => {
    if (path === "/schedule") return Promise.resolve({});
    if (String(path).startsWith("/schedule/history")) return Promise.resolve([]);
    if (path === "/notify-targets") return Promise.resolve({ targets: [] });
    return Promise.resolve({});
  });
  uiConfirmMock.mockReset().mockResolvedValue(false);
});

const task = { name: "nightly", cron: "0 9 * * *", role: "ops", prompt: "巡检", enabled: true };

describe("Schedule：行内减噪——日期/负责人/状态默认只读展示，编辑收进表单", () => {
  test("行内无任何输入/日期控件；有值时显示「计划 开始 → 完成」一行；立即运行常驻", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/schedule") return Promise.resolve({ nightly: { ...task, assignee: "甲", planStart: "2026-06-01", planEnd: "2026-06-30", status: "进行中" } });
      if (String(path).startsWith("/schedule/history")) return Promise.resolve([]);
    if (path === "/notify-targets") return Promise.resolve({ targets: [] });
      return Promise.resolve({});
    });
    const { container } = render(<Schedule roles={{ ops: { name: "ops", displayName: "运维" } as any }} onError={vi.fn()}/>);
    await screen.findByText("nightly");
    // 只读态：行内不再常驻 4 个可编辑控件（assignee/date×2/status）
    expect(container.querySelector(".sched-meta input")).toBeNull();
    expect(container.querySelector(".sched-meta select")).toBeNull();
    expect(container.querySelector(".sched-meta input[type=date]")).toBeNull();
    // 负责人/状态只读文本
    expect(screen.getByText("甲")).toBeInTheDocument();
    expect(screen.getByText("进行中")).toBeInTheDocument();// 计划合并为「计划 开始 → 完成」一行文本
    expect(screen.getByText((_, el) => el?.className === "sm-cell sm-plan" && el.textContent === "计划 2026-06-01 → 2026-06-30")).toBeInTheDocument();
    // 立即运行保持常驻
    expect(screen.getByRole("button", { name: "立即运行" })).toBeInTheDocument();
  });

  test("编辑停用任务保存后仍为停用（enabled 不被表单缺省值静默重开）", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/schedule") return Promise.resolve({ nightly: { ...task, enabled: false } });
      if (String(path).startsWith("/schedule/history")) return Promise.resolve([]);
    if (path === "/notify-targets") return Promise.resolve({ targets: [] });
      return Promise.resolve({});
    });
    render(<Schedule roles={{ ops: { name: "ops", displayName: "运维" } as any }} onError={vi.fn()}/>);
    await screen.findByText("nightly");
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    fireEvent.click(await screen.findByRole("button", { name: "保存" }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("/schedule", expect.objectContaining({ name: "nightly", enabled: false })));
  });

  test("计划空值 → 不出「计划 …」行；点「编辑」→ 表单出现计划开始/完成日期控件", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/schedule") return Promise.resolve({ nightly: { ...task } });
      if (String(path).startsWith("/schedule/history")) return Promise.resolve([]);
    if (path === "/notify-targets") return Promise.resolve({ targets: [] });
      return Promise.resolve({});
    });
    const { container } = render(<Schedule roles={{ ops: { name: "ops", displayName: "运维" } as any }} onError={vi.fn()}/>);
    await screen.findByText("nightly");
    expect(container.querySelector(".sm-plan")!.textContent).toBe(""); // 空值不占行
    expect(container.querySelector(".sm-assignee")!.textContent).toBe(""); // 负责人空值不渲染占位
    expect(container.querySelectorAll(".sched-meta-ro .sm-cell")[2]!.textContent).toBe(""); // 状态空值不渲染占位
    expect(container.querySelector(".sched-meta-ro")!.textContent).not.toContain("--"); // 无任何「--」残留
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    const start = await screen.findByLabelText("计划开始");
    expect(start).toHaveAttribute("type", "date");
    expect(screen.getByLabelText("计划完成")).toHaveAttribute("type", "date");
    expect(screen.getByLabelText(/负责人/)).toBeInTheDocument(); // 其它可编辑字段同在表单
  });
});

describe("Schedule：设置中心分区页结构对齐", () => {
  test("无任务 → .set-empty 空状态卡（带新建引导）；新建表单走 .set-field 上置标签", async () => {
    const { container } = render(<Schedule roles={{ ops: { name: "ops", displayName: "运维" } as any }} onError={vi.fn()} />);
    await screen.findByRole("button", { name: "+ 新建任务" });
    const empty = container.querySelector(".set-empty");
    expect(empty).not.toBeNull(); // 空状态卡（原来只有统计 0）
    expect(empty).toHaveTextContent("还没有定时任务");
    expect(empty).toHaveTextContent("新建任务");
    fireEvent.click(screen.getByRole("button", { name: "+ 新建任务" }));
    expect((screen.getByLabelText("任务名") as HTMLInputElement).closest(".set-field")).not.toBeNull();
    expect(screen.getByLabelText(/执行周期/)).toBeInTheDocument(); // 原 placeholder「cron（*/30 * * * *）」→ 上置标签
    expect(screen.getByLabelText(/计划开始/)).toBeInTheDocument();
    expect(screen.getByLabelText(/任务提示词/)).toBeInTheDocument();
    expect((screen.getByLabelText(/任务提示词/) as HTMLTextAreaElement).tagName).toBe("TEXTAREA");
  });
  test("页头 .set-head：标题「定时任务」+ 统计 hint + 右侧主操作；独立统计卡已删除", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/schedule") return Promise.resolve({ nightly: { ...task, lastRun: { at: "2026-06-01T09:00:00Z", reply: "ok", ok: true } } });
      if (String(path).startsWith("/schedule/history")) return Promise.resolve([]);
    if (path === "/notify-targets") return Promise.resolve({ targets: [] });
      return Promise.resolve({});
    });
    const { container } = render(<Schedule roles={{ ops: { name: "ops", displayName: "运维" } as any }} onError={vi.fn()}/>);
    await screen.findByText("nightly");
    expect(container.querySelector(".stats")).toBeNull(); // 三大统计卡删除
    const head = container.querySelector(".set-head");
    expect(head?.querySelector("strong")).toHaveTextContent("定时任务");
    const hint = head?.querySelector(".set-hint");
    expect(hint).toHaveTextContent("1 个任务 · 1 启用中");
    expect(hint).toHaveTextContent(/上次成功：/); // 语义改为「上次成功：时间」（仅存在成功记录时）
    expect(head?.querySelector(".set-head-actions button.primary")).toHaveTextContent("+ 新建任务");
    // 空列表：0 任务 · 0 启用中，无「上次成功」段
    apiMock.mockImplementation((path: string) => (path === "/schedule" ? Promise.resolve({}) : Promise.resolve([])));
    const { container: c2 } = render(<Schedule roles={{ ops: { name: "ops", displayName: "运维" } as any }} onError={vi.fn()}/>);
    await screen.findByText("还没有定时任务");
    expect(c2.querySelector(".set-hint")).toHaveTextContent("0 个任务 · 0 启用中");
    expect(c2.querySelector(".set-hint")!.textContent).not.toContain("上次成功");
  });
  test("行内动作横排：立即运行/编辑为 .plink，删除为 .danger-btn 且保留二次确认", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/schedule") return Promise.resolve({ nightly: { ...task } });
      if (String(path).startsWith("/schedule/history")) return Promise.resolve([]);
    if (path === "/notify-targets") return Promise.resolve({ targets: [] });
      return Promise.resolve({});
    });
    const { container } = render(<Schedule roles={{ ops: { name: "ops", displayName: "运维" } as any }} onError={vi.fn()}/>);
    await screen.findByText("nightly");
    const actions = container.querySelector(".row-actions");
    expect(actions).not.toBeNull();
    expect(actions!.querySelector("button.plink")).toHaveTextContent("立即运行");
    expect(actions!.querySelectorAll("button.plink")[1]).toHaveTextContent("编辑");
    expect(actions!.querySelector("button.danger-btn")).toHaveTextContent("删除");
    // 删除保留二次确认：取消则不发 DELETE
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(uiConfirmMock).toHaveBeenCalledWith("删除任务 nightly？", { danger: true });
    expect(apiMock).not.toHaveBeenCalledWith("/schedule", expect.objectContaining({ method: "DELETE" }));
  });
  test("prompt 两行截断：完整内容进 title，点按展开（aria-expanded）", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/schedule") return Promise.resolve({ nightly: { ...task, prompt: "第一行\n第二行\n第三行（较长内容）" } });
      if (String(path).startsWith("/schedule/history")) return Promise.resolve([]);
    if (path === "/notify-targets") return Promise.resolve({ targets: [] });
      return Promise.resolve({});
    });
    const { container } = render(<Schedule roles={{ ops: { name: "ops", displayName: "运维" } as any }} onError={vi.fn()}/>);
    await screen.findByText("nightly");
    const p = container.querySelector("p.sched-prompt");
    expect(p).not.toBeNull();
    expect(p).toHaveAttribute("title", "第一行\n第二行\n第三行（较长内容）");
    expect(p).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(p!);
    expect(p).toHaveClass("sched-prompt-open");
    expect(p).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(p!);
    expect(p).not.toHaveClass("sched-prompt-open"); // 再点收起
  });
});
