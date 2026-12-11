// wecom-channel-panel.test.tsx — CU-2 #4 频道面板组件测试：secret 脱敏回显形态 / 状态灯四态渲染 / 测试发送与单频道启停的请求面。
// 网络层桩：vi.mock 掉 ../api——面板的一切请求都打在桩上，按 path 分发 canned 响应。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { WecomChannelPanel } from "./wecom-channel-panel";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));
vi.mock("./api", () => ({ api: apiMock }));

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
    return Promise.resolve({ ok: true, connected: [], kept: [], disconnected: [] });
  });
}

beforeEach(() => { apiMock.mockReset(); stubApi(); });

describe("secret 脱敏回显（呈现「已配置（尾 4 位）」而非空密码框）", () => {
  test("masked 明文配置：显示尾 4 位 + 更换按钮，不渲染 password 输入框", async () => {
    render(<WecomChannelPanel onError={() => {}} />);
    await waitFor(() => expect(screen.getByText(/已配置（尾 4 位 2345）/)).toBeInTheDocument());
    expect(screen.queryByPlaceholderText(/Secret/)).toBeNull(); // 未点「更换」前没有密码框
    // 点击「更换」→ 出现空密码框（输入新值才会覆盖）；两个 wecom 频道都有「更换」，取第一个
    fireEvent.click(screen.getAllByTitle(/输入新 secret/)[0]);
    expect(screen.getByPlaceholderText(/Secret/)).toHaveValue("");
  });
  test("secretEnv 配置：显示 env 状态（secretReady）而非密码框", async () => {
    render(<WecomChannelPanel onError={() => {}} />);
    await waitFor(() => expect(screen.getByText(/已配置（env: WE_COM_X_SECRET）/)).toBeInTheDocument());
    expect(screen.getByText(/✓/)).toBeInTheDocument();
  });
});

describe("连接状态灯（四态）", () => {
  test("connected 绿 / error 红 / 无状态灰（默认未连接），detail 进 tooltip", async () => {
    render(<WecomChannelPanel onError={() => {}} />);
    await waitFor(() => expect(screen.getByText("已连接")).toBeInTheDocument());
    expect(screen.getByText("错误")).toBeInTheDocument();
    expect(screen.getByTitle(/已连接/)).toBeInTheDocument();
    expect(screen.getByTitle(/错误/)).toBeInTheDocument();
    expect(screen.getByTitle("错误：auth failed")).toBeInTheDocument();
    // 状态灯：outer wrapper 带 title，其首子元素是 .set-lamp 语义类色点（ok/warn/error/off 无修饰）
    const dotCls = screen.getAllByTitle(/^(已连接|未连接)$/).map((el) => (el.firstChild as HTMLElement).className);
    expect(dotCls).toContain("set-lamp ok");    // connected → ok
    expect(dotCls).toContain("set-lamp");       // 假频道无状态 → off（无修饰类）
    expect((screen.getByTitle("错误：auth failed").firstChild as HTMLElement).className).toBe("set-lamp error"); // error → 红
  });
  test("状态数据来自 /channels/status 轮询", async () => {
    render(<WecomChannelPanel onError={() => {}} />);
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("/channels/status"));
  });
});

describe("测试发送与单频道启停（请求面）", () => {
  test("发送按钮 → POST /channels/test-send {name, chatId, text}", async () => {
    render(<WecomChannelPanel onError={() => {}} />);
    const chatIdInputs = await waitFor(() => screen.getAllByPlaceholderText("目标 chatId"));
    const textInputs = screen.getAllByPlaceholderText("测试文本");
    fireEvent.change(chatIdInputs[0], { target: { value: "wr_g1" } });
    fireEvent.change(textInputs[0], { target: { value: "hello" } });
    const sendButtons = screen.getAllByRole("button", { name: "发送" });
    fireEvent.click(sendButtons[0]);
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("/channels/test-send", { name: "日志机器人", chatId: "wr_g1", text: "hello" }));
    expect(await screen.findByText("✓ 已送达")).toBeInTheDocument();
  });
  test("停用勾选 → POST /channels/toggle {name, enabled:false}（单频道启停）", async () => {
    render(<WecomChannelPanel onError={() => {}} />);
    const checkboxes = await waitFor(() => screen.getAllByRole("checkbox"));
    fireEvent.click(checkboxes[0]); // 日志机器人：true → false
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("/channels/toggle", { name: "日志机器人", enabled: false }));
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
    const cb = await waitFor(() => screen.getByRole("checkbox")) as HTMLInputElement;
    fireEvent.click(cb);
    await waitFor(() => expect(onErr).toHaveBeenCalledWith(expect.stringContaining("不存在")));
    expect(cb.checked).toBe(true); // 回退
  });
});

describe("保存（delta 重连文案）", () => {
  test("新增频道在列表标题行 .set-head-actions（primary）；表单行走 .set-field（标签在上）", async () => {
    const { container } = render(<WecomChannelPanel onError={() => {}} />);
    await waitFor(() => expect(screen.getAllByPlaceholderText("目标 chatId").length).toBeGreaterThan(0));
    const head = container.querySelector(".set-head");
    expect(head?.querySelector("strong")).toHaveTextContent("频道列表");
    expect(head?.querySelector(".set-head-actions button.primary")).toHaveTextContent("＋ 新增频道");
    const field = container.querySelector(".channel-card .set-field");
    expect(field?.querySelector(":scope > span")).toHaveTextContent("类型");
    expect(field?.querySelector("select")).toBeInTheDocument();
    expect(container.querySelectorAll(".channel-card .set-field").length).toBeGreaterThanOrEqual(3); // 类型/Bot ID/Bot Secret/绑定角色/测试发送
  });
  test("保存按钮 → POST /channels/save，重连/保持/断开计数走 toast（onError info）", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/channels") return Promise.resolve({ channels: [maskedCh] });
      if (path === "/channels/status") return Promise.resolve({ statuses: {} });
      if (path === "/roles") return Promise.resolve({});
      if (path === "/channels/save") return Promise.resolve({ ok: true, connected: ["日志机器人"], kept: [], disconnected: [] });
      return Promise.resolve({});
    });
    const onErr = vi.fn();
    render(<WecomChannelPanel onError={onErr} />);
    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "保存" })));
    await waitFor(() => expect(onErr).toHaveBeenCalledWith(expect.stringContaining("重连 日志机器人，保持连接 0，断开 0"), "info"));
  });
});
