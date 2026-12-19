// wecom-channel-panel.test.tsx — 频道面板（列表化重做）组件测试：行卡片结构（状态灯四态 / chips / 无常驻表单）/
// 弹窗打开与标题（lock 防丢输入、打开聚焦首输入框）/ 保存走 /channels/save（masked 原样回存、更换流程、失败留弹窗）/
// 启停开关与测试发送、删除危险确认的请求面。
// 网络层桩：vi.mock 掉 ./api——面板的一切请求都打在桩上，按 path 分发 canned 响应；uiConfirm/uiPrompt 打在 ./ui 桩上。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { WecomChannelPanel } from "./wecom-channel-panel";

const { apiMock, confirmMock, promptMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
  confirmMock: vi.fn(),
  promptMock: vi.fn(),
}));
vi.mock("./api", () => ({ api: apiMock }));
vi.mock("./ui", () => ({ uiConfirm: (...a: unknown[]) => confirmMock(...a), uiPrompt: (...a: unknown[]) => promptMock(...a) }));

const maskedCh = {
  type: "wecom", name: "日志机器人", botId: "b1", secret: "***2345", role: "logbot", enabled: true, masked: true,
};
const envCh = {
  type: "wecom", name: "环境变量频道", botId: "b2", secret: "", secretEnv: "WE_COM_X_SECRET", role: "assistant", enabled: true, masked: true, secretReady: true,
};

function stubApi(opts?: { statuses?: Record<string, any> }) {
  apiMock.mockImplementation((path: string, body?: unknown) => {
    if (path === "/channels") return Promise.resolve({ channels: [maskedCh, envCh, { type: "mock", name: "假频道", role: "assistant", enabled: true, masked: true }] });
    if (path === "/channels/status") return Promise.resolve({ statuses: opts?.statuses ?? { "日志机器人": { status: "connected", at: "t" }, "环境变量频道": { status: "error", detail: "auth failed", at: "t" } } });
    if (path === "/roles") return Promise.resolve({ logbot: { displayName: "日志" }, assistant: { displayName: "助手" } });
    if (path === "/notify-config") return Promise.resolve({ wecomWebhook: null, envFallback: null, active: null, pushEnabled: true, source: null });
    if (path === "/notify-targets") return Promise.resolve({ targets: [] });
    return Promise.resolve({ ok: true, connected: [], kept: [], disconnected: [] });
  });
}

const chipTexts = (row: Element) => Array.from(row.querySelectorAll(".chips code")).map((el) => el.textContent ?? "");
const saveCall = () => apiMock.mock.calls.find((c) => c[0] === "/channels/save");
// 等行卡片渲染完成（NodeList 恒 truthy，不能直接当 waitFor 条件）
const waitForRows = async (container: HTMLElement) => {
  await waitFor(() => expect(container.querySelectorAll(".row-card.ch-row").length).toBe(3));
  return container.querySelectorAll(".row-card.ch-row");
};

beforeEach(() => {
  apiMock.mockReset();
  stubApi();
  confirmMock.mockReset().mockResolvedValue(true); // 删除确认默认通过
  promptMock.mockReset().mockResolvedValue(null); // 测试发送默认取消（不打请求）
});

describe("列表结构（行卡片：状态灯 + 名称 + chips + 右侧操作）", () => {
  test("每频道一行 .row-card.ch-row：四态状态灯类 + 粗体名称 + chips（类型/角色/启停/密钥尾4位）", async () => {
    const { container } = render(<WecomChannelPanel onError={() => {}} />);
    await waitFor(() => expect(screen.getAllByText("已连接").length).toBeGreaterThan(0));
    const rows = container.querySelectorAll(".row-card.ch-row");
    expect(rows).toHaveLength(3);
    // 状态灯：connected → ok / error → 红 / 无状态 → off（无修饰类）；detail 进 tooltip
    expect(rows[0].querySelector(".set-lamp")!.className).toBe("set-lamp ok");
    expect(rows[1].querySelector(".set-lamp")!.className).toBe("set-lamp error");
    expect(rows[2].querySelector(".set-lamp")!.className).toBe("set-lamp");
    expect(rows[1].querySelector(".ch-lamp")).toHaveAttribute("title", "错误：auth failed");
    // 名称粗体
    expect(rows[0].querySelector(".ch-name")).toHaveTextContent("日志机器人");
    // chips：类型「企微」、绑定角色、已启用、密钥尾 4 位（脱敏）
    const chips0 = chipTexts(rows[0]);
    expect(chips0).toContain("企微");
    expect(chips0.some((t) => t.includes("logbot"))).toBe(true);
    expect(chips0).toContain("已启用");
    expect(chips0.some((t) => t.includes("尾 4 位 2345"))).toBe(true);
    // env 频道 chip：env 变量名 + 设置状态
    expect(chipTexts(rows[1]).some((t) => t.includes("WE_COM_X_SECRET") && t.includes("✓"))).toBe(true);
  });

  test("卡片上不再有常驻表单：无输入框/下拉/复选框；操作区为启停开关、测试发送、编辑、删除（删除 danger-btn）", async () => {
    const { container } = render(<WecomChannelPanel onError={() => {}} />);
    await waitFor(() => expect(container.querySelectorAll(".row-card.ch-row").length).toBe(3));
    expect(container.querySelector(".ch-row input")).toBeNull();
    expect(container.querySelector(".ch-row select")).toBeNull();
    expect(container.querySelector(".ch-row textarea")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    // 右侧操作入口
    expect(screen.getByRole("button", { name: "日志机器人 启停开关" })).toHaveClass("switch", "on");
    expect(screen.getAllByRole("button", { name: "测试发送" })).toHaveLength(3);
    expect(screen.getAllByRole("button", { name: "编辑" })).toHaveLength(3);
    const dels = screen.getAllByRole("button", { name: "删除" });
    expect(dels).toHaveLength(3);
    expect(dels[0]).toHaveClass("danger-btn");
    // 新增入口仍在标题行操作槽（唯一主 CTA）
    const head = container.querySelector(".set-head");
    expect(head?.querySelector("strong")).toHaveTextContent("频道列表");
    expect(head?.querySelector(".set-head-actions button.primary")).toHaveTextContent("＋ 新增频道");
  });
});

describe("弹窗（新增/编辑）", () => {
  test("「＋ 新增频道」→ Modal 标题「新增频道」，lock=true 点遮罩不关（防丢输入），打开聚焦名称输入框，取消可关", async () => {
    const { container } = render(<WecomChannelPanel onError={() => {}} />);
    await waitFor(() => expect(container.querySelectorAll(".row-card.ch-row").length).toBe(3));
    fireEvent.click(screen.getByRole("button", { name: "＋ 新增频道" }));
    expect(screen.getByText("新增频道")).toBeInTheDocument();
    const overlay = container.querySelector(".modal-overlay");
    expect(overlay).not.toBeNull();
    fireEvent.click(overlay!); // lock：遮罩点击不关闭
    expect(container.querySelector(".modal-overlay")).not.toBeNull();
    const nameInput = screen.getByPlaceholderText(/频道名/) as HTMLInputElement;
    expect(document.activeElement).toBe(nameInput); // 打开聚焦第一个输入框
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(container.querySelector(".modal-overlay")).toBeNull();
  });

  test("行内「编辑」→ 标题「编辑频道 · 日志机器人」，字段预填现值；masked secret 显示尾 4 位 + 更换按钮（无密码框）", async () => {
    const { container } = render(<WecomChannelPanel onError={() => {}} />);
    const rows = await waitForRows(container);
    fireEvent.click(rows[0].querySelector(".ch-actions .plink:nth-child(3)")!); // 编辑
    expect(screen.getByText("编辑频道 · 日志机器人")).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/频道名/)).toHaveValue("日志机器人");
    expect(screen.getByPlaceholderText("Bot ID")).toHaveValue("b1");
    expect((screen.getAllByRole("combobox")[1] as HTMLSelectElement).value).toBe("logbot");
    expect(screen.getByText(/已配置（尾 4 位 2345）/)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/Secret/)).toBeNull(); // 未点「更换」前没有密码框
  });

  test("「更换」→ 出现空密码框与 Secret Env 字段（沿用原更换流程）", async () => {
    const { container } = render(<WecomChannelPanel onError={() => {}} />);
    const rows = await waitForRows(container);
    fireEvent.click(rows[0].querySelector(".ch-actions .plink:nth-child(3)")!);
    fireEvent.click(screen.getByTitle(/输入新 secret/));
    const pw = screen.getByPlaceholderText(/Secret/) as HTMLInputElement;
    expect(pw).toHaveValue("");
    expect(pw).toHaveAttribute("type", "password");
    expect(screen.getByPlaceholderText(/WE_COM_LOGBOT_SECRET/)).toBeInTheDocument();
  });
});

describe("保存调用（delta 重连）", () => {
  test("新增：弹窗保存 → POST /channels/save 全量列表含新频道；toast 反馈重连数；成功关弹窗", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/channels") return Promise.resolve({ channels: [maskedCh] });
      if (path === "/channels/status") return Promise.resolve({ statuses: {} });
      if (path === "/roles") return Promise.resolve({ logbot: { displayName: "日志" } });
      if (path === "/channels/save") return Promise.resolve({ ok: true, connected: ["新频道"], kept: ["日志机器人"], disconnected: [] });
      return Promise.resolve({});
    });
    const onErr = vi.fn();
    const { container } = render(<WecomChannelPanel onError={onErr} />);
    await waitFor(() => expect(container.querySelector(".row-card.ch-row")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "＋ 新增频道" }));
    fireEvent.change(screen.getByPlaceholderText(/频道名/), { target: { value: "新频道" } });
    fireEvent.change(screen.getByPlaceholderText("Bot ID"), { target: { value: "b9" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(saveCall()).toBeTruthy());
    const body = saveCall()![1] as { channels: any[] };
    expect(body.channels).toHaveLength(2);
    expect(body.channels[1]).toMatchObject({ name: "新频道", botId: "b9", type: "wecom", role: "logbot", enabled: true });
    await waitFor(() => expect(onErr).toHaveBeenCalledWith(expect.stringContaining("重连 新频道，保持连接 1，断开 0"), "info"));
    expect(container.querySelector(".modal-overlay")).toBeNull(); // 成功关弹窗
  });

  test("编辑 masked 频道不动 secret → 原样回存（***2345），不覆盖真实 secret；不保存明文", async () => {
    const { container } = render(<WecomChannelPanel onError={() => {}} />);
    const rows = await waitForRows(container);
    fireEvent.click(rows[0].querySelector(".ch-actions .plink:nth-child(3)")!);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(saveCall()).toBeTruthy());
    const saved = (saveCall()![1] as { channels: any[] }).channels[0];
    expect(saved.secret).toBe("***2345"); // masked 回显原样回存 = 后端合并语义保留真实值
    expect(saved.name).toBe("日志机器人");
  });

  test("保存失败：错误留在弹窗内（role=alert），弹窗不关、不弹全局 toast", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/channels") return Promise.resolve({ channels: [] });
      if (path === "/channels/status") return Promise.resolve({ statuses: {} });
      if (path === "/roles") return Promise.resolve({});
      if (path === "/channels/save") return Promise.reject(new Error("频道名重复"));
      return Promise.resolve({});
    });
    const onErr = vi.fn();
    const { container } = render(<WecomChannelPanel onError={onErr} />);
    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "＋ 新增频道" })));
    fireEvent.change(screen.getByPlaceholderText(/频道名/), { target: { value: "新频道" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("频道名重复");
    expect(container.querySelector(".modal-overlay")).not.toBeNull();
    expect(onErr).not.toHaveBeenCalled();
  });
});

describe("单频道启停与测试发送（行内操作，沿用现有接口）", () => {
  test("启停开关 → POST /channels/toggle {name, enabled:false}，乐观翻转（switch 类变化）+ toast", async () => {
    const onErr = vi.fn();
    const { container } = render(<WecomChannelPanel onError={onErr} />);
    const sw = await waitFor(() => screen.getByRole("button", { name: "日志机器人 启停开关" }));
    fireEvent.click(sw); // true → false
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("/channels/toggle", { name: "日志机器人", enabled: false }));
    expect(sw).not.toHaveClass("on"); // 乐观翻转
    await waitFor(() => expect(onErr).toHaveBeenCalledWith(expect.stringContaining("已停用（断开）"), "info"));
  });

  test("toggle 失败：开关回退 + onError 上报（UI 与盘上状态一致）", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/channels") return Promise.resolve({ channels: [maskedCh] });
      if (path === "/channels/status") return Promise.resolve({ statuses: {} });
      if (path === "/roles") return Promise.resolve({});
      if (path === "/channels/toggle") return Promise.reject(new Error("频道 日志机器人 不存在（先保存再启停）"));
      return Promise.resolve({});
    });
    const onErr = vi.fn();
    render(<WecomChannelPanel onError={onErr} />);
    const sw = await waitFor(() => screen.getByRole("button", { name: "日志机器人 启停开关" })) as HTMLButtonElement;
    expect(sw).toHaveClass("on");
    fireEvent.click(sw);
    await waitFor(() => expect(onErr).toHaveBeenCalledWith(expect.stringContaining("不存在")));
    expect(sw).toHaveClass("on"); // 回退
  });

  test("测试发送：两次输入弹层（chatId/文本）→ POST /channels/test-send {name, chatId, text}，结果 toast", async () => {
    promptMock.mockImplementation((msg: string) => (msg.includes("chatId") ? Promise.resolve("wr_g1") : Promise.resolve("hello")));
    const onErr = vi.fn();
    const { container } = render(<WecomChannelPanel onError={onErr} />);
    const rows = await waitForRows(container);
    fireEvent.click(rows[0].querySelector(".ch-actions .plink:nth-child(2)")!); // 测试发送
    await waitFor(() => expect(promptMock).toHaveBeenCalledWith(expect.stringContaining("chatId"), ""));
    await waitFor(() => expect(promptMock).toHaveBeenCalledWith(expect.stringContaining("发送文本"), "ping"));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("/channels/test-send", { name: "日志机器人", chatId: "wr_g1", text: "hello" }));
    await waitFor(() => expect(onErr).toHaveBeenCalledWith(expect.stringContaining("测试已送达"), "info"));
  });

  test("测试发送取消：输入弹层返回 null → 不发请求", async () => {
    const { container } = render(<WecomChannelPanel onError={() => {}} />);
    const rows = await waitForRows(container);
    fireEvent.click(rows[0].querySelector(".ch-actions .plink:nth-child(2)")!);
    await waitFor(() => expect(promptMock).toHaveBeenCalled());
    expect(apiMock).not.toHaveBeenCalledWith("/channels/test-send", expect.anything());
  });
});

describe("删除（危险确认 + 全量保存持久化）", () => {
  test("删除 → uiConfirm(danger:true)；确认后 POST /channels/save 列表不含该频道，toast 反馈", async () => {
    const onErr = vi.fn();
    const { container } = render(<WecomChannelPanel onError={onErr} />);
    const rows = await waitForRows(container);
    fireEvent.click(rows[0].querySelector(".danger-btn")!);
    await waitFor(() => expect(confirmMock).toHaveBeenCalledWith("删除频道 日志机器人？（连接将断开，不可恢复）", { danger: true }));
    await waitFor(() => expect(saveCall()).toBeTruthy());
    const body = saveCall()![1] as { channels: any[] };
    expect(body.channels).toHaveLength(2);
    expect(body.channels.some((c) => c.name === "日志机器人")).toBe(false);
    await waitFor(() => expect(onErr).toHaveBeenCalledWith(expect.stringContaining("已删除 日志机器人"), "info"));
  });

  test("删除取消：不提交保存", async () => {
    confirmMock.mockResolvedValue(false);
    const { container } = render(<WecomChannelPanel onError={() => {}} />);
    const rows = await waitForRows(container);
    fireEvent.click(rows[0].querySelector(".danger-btn")!);
    await waitFor(() => expect(confirmMock).toHaveBeenCalled());
    expect(saveCall()).toBeUndefined();
  });
});
