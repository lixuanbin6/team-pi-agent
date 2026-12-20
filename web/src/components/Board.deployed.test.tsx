// Board.deployed.test.tsx — PLAN-DEPLOY-CONFIG-UI 阶段 2：Board deployed 闸门两条流（集成，真实 Board 组件）。
// ① 首次发布引导流：项目无 publish 块（GET /projects/:ws/publish 404）→ 点「确认部署」拉起 FirstPublishGuide
//    → 填 job 确认「发布并记住」→ /advance 载荷带 publish 块 + environment，且不再叠通用 uiConfirm
// ② 已配置流：项目有 publish 块 → uiPick 选环境 → 通用 uiConfirm → /advance 只带 environment 不带 publish
// ③ 取消引导（弹窗取消）→ 不发 /advance；连接缺失 → 人话提示去「设置 · 发布配置」
// 网络层桩：mock ../api 按 path 分发；ui 确认桩：mock ../ui（uiPick/uiConfirm）。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { AppContext, type AppCtx } from "../state/AppContext";
import { useTicketStore } from "../stores/ticket";
import { Board } from "./Board";
import type { Ticket } from "../model";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args), base: "/api" }));
const uiConfirmMock = vi.fn();
const uiPickMock = vi.fn();
vi.mock("../ui", () => ({ uiConfirm: (...a: unknown[]) => uiConfirmMock(...a), uiPrompt: vi.fn(), uiPick: (...a: unknown[]) => uiPickMock(...a) }));

const deployCfg = {
  enabled: true, adapter: "jenkins", registered: true,
  environments: [{ id: "test", label: "测试环境" }, { id: "test2", label: "测试环境2" }],
  connections: { "jenkins-dev": { adapter: "jenkins", options: { url: "https://ci.example.com/" }, hasToken: true, userMasked: "" } },
};
const ticket = (over: Partial<Ticket> = {}): Ticket => ({ id: "HLKCRM-1234", stage: "testing", project: "hlk", updatedAt: "2026-12-14T08:00:00.000Z", ...over });

function renderBoard(tk: Ticket) {
  const ctx: AppCtx = {
    state: { tickets: { [tk.id]: tk } } as AppCtx["state"],
    roles: {}, project: "hlk", selected: "",
    onSelect: vi.fn(), busyList: [],
    onRefresh: vi.fn(() => Promise.resolve()), tickets: { [tk.id]: tk },
    onSelectTicket: vi.fn(), refresh: vi.fn(() => Promise.resolve()), onError: vi.fn(),
  };
  useTicketStore.setState({ loaded: true, loadError: null, state: ctx.state, selected: "" });
  return { ctx, ...render(<AppContext.Provider value={ctx}><Board onChat={vi.fn()}/></AppContext.Provider>) };
}

beforeEach(() => {
  apiMock.mockReset();
  uiConfirmMock.mockReset().mockResolvedValue(true);
  uiPickMock.mockReset().mockResolvedValue("test");
  // PLAN-UI-UNIFY 二期批次A：默认视图改为 focus 后，本套测试沿用原 list 视图环境（TicketList 的 advance 按钮无「⏎」后缀，看板视图带后缀会破坏 name 精确匹配）
  localStorage.setItem("pi:board-view", "list");
});

describe("Board deployed 闸门（PLAN-DEPLOY-CONFIG-UI 阶段 2）", () => {
  test("首次发布引导流：无 publish 块 → 弹引导 → 填 job 确认记住 → /advance 带 publish+environment 且不叠 uiConfirm", async () => {
    apiMock.mockImplementation((path: string, body?: unknown) => {
      if (path === "/deploy/config") return Promise.resolve(deployCfg);
      if (path.startsWith("/projects/hlk/publish")) return Promise.reject(Object.assign(new Error("没有发布配置"), { status: 404 }));
      if (String(path).startsWith("/deploy/jobs")) return Promise.resolve({ ok: true, connection: "jenkins-dev", jobs: ["hlk-mon"] });
      if (path === "/advance") return Promise.resolve({ ok: true });
      return Promise.resolve({ tickets: {} });
    });
    const { ctx } = renderBoard(ticket());
    fireEvent.click(await screen.findByRole("button", { name: "确认部署" }));
    const dialog = await screen.findByRole("dialog", { name: "首次发布引导 HLKCRM-1234" });
    expect(dialog.textContent).toContain("首次发布");
    fireEvent.change(screen.getByLabelText("发布目标 job"), { target: { value: "hlk-mon" } });
    fireEvent.click(screen.getByRole("button", { name: "确认发布并记住" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/advance", expect.objectContaining({
      id: "HLKCRM-1234", to: "deployed", confirm: true, environment: "test",
      publish: { connection: "jenkins-dev", target: "hlk-mon", envParams: { test: "test", test2: "test2" } },
    })));
    // 引导弹窗内已含全信息拍板 → 不再叠通用 uiConfirm（与风险票定制确认同款先例）
    expect(uiConfirmMock).not.toHaveBeenCalled();
    // 成功后刷新看板
    await vi.waitFor(() => expect(ctx.onRefresh).toHaveBeenCalled());
  });

  test("已配置流：有 publish 块 → uiPick 选环境 → uiConfirm → /advance 只带 environment 不带 publish", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/deploy/config") return Promise.resolve(deployCfg);
      if (path.startsWith("/projects/hlk/publish")) return Promise.resolve({ workspace: "hlk", publish: { connection: "jenkins-dev", target: "hlk-mon", envParams: { test: "test" } } });
      if (path === "/advance") return Promise.resolve({ ok: true });
      return Promise.resolve({ tickets: {} });
    });
    const { ctx } = renderBoard(ticket());
    fireEvent.click(await screen.findByRole("button", { name: "确认部署" }));
    await vi.waitFor(() => expect(uiPickMock).toHaveBeenCalled());
    expect(String(uiPickMock.mock.calls[0][0])).toContain("部署到哪个环境");
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/advance", { id: "HLKCRM-1234", to: "deployed", confirm: true, environment: "test" }));
    expect(uiConfirmMock).toHaveBeenCalled(); // 已配置流保留通用确认
    expect(screen.queryByRole("dialog", { name: /首次发布引导/ })).toBeNull();
    await vi.waitFor(() => expect(ctx.onRefresh).toHaveBeenCalled());
  });

  test("取消引导 → 不发 /advance；连接缺失 → 提示去「设置 · 发布配置」且不发 /advance", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/deploy/config") return Promise.resolve(deployCfg);
      if (path.startsWith("/projects/hlk/publish")) return Promise.reject(Object.assign(new Error("没有发布配置"), { status: 404 }));
      if (String(path).startsWith("/deploy/jobs")) return Promise.resolve({ ok: true, jobs: [] });
      return Promise.resolve({ tickets: {} });
    });
    const { ctx } = renderBoard(ticket());
    fireEvent.click(await screen.findByRole("button", { name: "确认部署" }));
    fireEvent.click(await screen.findByRole("button", { name: "取消" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog", { name: /首次发布引导/ })).toBeNull());
    expect(apiMock.mock.calls.some(([p]) => p === "/advance")).toBe(false);
    // 连接缺失（enabled 但 connections 空）：人话提示，不弹引导不发 advance
    apiMock.mockImplementation((path: string) => {
      if (path === "/deploy/config") return Promise.resolve({ ...deployCfg, connections: {} });
      if (path.startsWith("/projects/hlk/publish")) return Promise.reject(Object.assign(new Error("没有发布配置"), { status: 404 }));
      return Promise.resolve({ tickets: {} });
    });
    fireEvent.click(await screen.findByRole("button", { name: "确认部署" }));
    await vi.waitFor(() => expect(ctx.onError).toHaveBeenCalledWith(expect.stringContaining("设置 · 发布配置"), "warn"));
    expect(apiMock.mock.calls.some(([p]) => p === "/advance")).toBe(false);
  });
});
