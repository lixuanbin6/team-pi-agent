// providers.test.tsx — F3 供应商 UI：上次测试展示（时间 · 通过 x/y · 逐模型展开）+ 厂商预设下拉自动填充
// 网络层桩：mock ../api 按 path 分发（全部 resolve，拒绝路径不做未处理拒绝）。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { Providers } from "./providers";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args), base: "/api" }));

const lastTest = {
  at: "2026-12-09T08:00:00.000Z", total: 3, passed: 2,
  models: [{ id: "glm-5.4", ok: true, ms: 120 }, { id: "glm-5.3-flash", ok: false, error: "HTTP 429" }, { id: "glm-5.2", ok: true, ms: 340 }],
};

const provider = {
  name: "zai", hasKey: true, baseUrl: "https://api.z.ai/api/coding/paas/v4", api: "openai-completions", custom: false,
  models: [{ id: "glm-5.4", name: "glm-5.4", reasoning: true }, { id: "glm-5.3-flash", name: "glm-5.3-flash", reasoning: false }, { id: "glm-5.2", name: "glm-5.2", reasoning: true }],
  lastTest,
};

const presets = [
  { name: "zai", baseUrl: "https://api.z.ai/api/coding/paas/v4", api: "openai-completions", models: ["glm-5.4", "glm-5.3-flash"], evidence: "src/provider-models.ts 实测注释" },
  { name: "anthropic", baseUrl: "https://api.anthropic.com/v1", api: "anthropic-messages", models: ["claude-haiku-4-5"], evidence: ".agents/skills/… react-setup.md" },
];

beforeEach(() => {
  apiMock.mockReset();
  apiMock.mockImplementation((path: string, body?: unknown, opts?: { method?: string }) => {
    const method = opts?.method ?? (body !== undefined ? "POST" : "GET");
    if (path === "/providers" && method === "GET") return Promise.resolve([provider]);
    if (path === "/providers/usage") return Promise.resolve({ operator: "lixb", totals: { inTok: 0, outTok: 0, ms: 0 }, byModel: {}, recent: [] });
    if (path === "/providers/catalog") return Promise.resolve([]);
    if (path === "/providers/presets") return Promise.resolve(presets);
    if (path === "/settings") return Promise.resolve({ defaultProvider: "zai", defaultModel: "glm-5.4", defaultThinkingLevel: "high" });
    if (path === "/providers/test") return Promise.resolve({ ok: true, message: "3/3 个模型通过", at: "2026-12-10T12:00:00.000Z", total: 3, passed: 3, models: [{ id: "glm-5.4", ok: true, ms: 90 }, { id: "glm-5.3-flash", ok: true, ms: 95 }, { id: "glm-5.2", ok: true, ms: 99 }] });
    return Promise.resolve({ ok: true });
  });
});

describe("Providers：上次测试展示", () => {
  test("显示「上次测试：时间 · 通过 x/y」，展开可见逐模型 ok/延迟/错误", async () => {
    render(<Providers onError={vi.fn()} />);
    const summary = await screen.findByText(/上次测试/);
    expect(summary).toHaveTextContent("通过 2/3");
    // 逐模型行（details 内容在 DOM 中，即便折叠）：id + 失败错误摘要
    const rows = document.querySelectorAll(".last-test-models tbody tr");
    expect(rows.length).toBe(3);
    expect(rows[1]).toHaveTextContent("glm-5.3-flash");
    expect(rows[1]).toHaveTextContent("HTTP 429");
    expect(rows[0]).toHaveTextContent("120ms");
  });

  test("点「连接测试」→ 结果就地更新为最新一次（含时间戳）", async () => {
    render(<Providers onError={vi.fn()} />);
    await screen.findByText(/上次测试/);
    fireEvent.click(screen.getByText("连接测试"));
    await vi.waitFor(() => {
      const call = apiMock.mock.calls.find(([p]) => p === "/providers/test");
      expect(call?.[1]).toEqual({ name: "zai" });
    });
    await vi.waitFor(() => expect(document.querySelector(".last-test summary")).toHaveTextContent("通过 3/3"));
    expect(screen.getByText(/✓ 3\/3 个模型通过/)).toBeInTheDocument();
    const rows = document.querySelectorAll(".last-test-models tbody tr");
    expect(rows.length).toBe(3);
    expect(rows[0]).toHaveTextContent("90ms");
  });
});

describe("Providers：厂商预设下拉（自动填模板，仍可改）", () => {
  test("新建表单选预设 → 名称/Base URL/API/模型自动填充", async () => {
    render(<Providers onError={vi.fn()} />);
    fireEvent.click(await screen.findByText("+ 新增供应商"));
    const sel = await screen.findByLabelText("厂商预设");
    fireEvent.change(sel, { target: { value: "zai" } });
    expect((screen.getByPlaceholderText("如：zhipu-glm") as HTMLInputElement).value).toBe("zai");
    expect((screen.getByPlaceholderText("https://api.example.com/v1") as HTMLInputElement).value).toBe("https://api.z.ai/api/coding/paas/v4");
    expect(document.querySelectorAll(".model-row").length).toBe(2);
    expect(document.querySelector(".model-row code")).toHaveTextContent("glm-5.4");
    expect((screen.getByLabelText("厂商预设") as HTMLSelectElement).value).toBe(""); // 下拉回位，可继续改
  });

  test("选 anthropic 预设 → API 格式切到 anthropic-messages", async () => {
    render(<Providers onError={vi.fn()} />);
    fireEvent.click(await screen.findByText("+ 新增供应商"));
    fireEvent.change(await screen.findByLabelText("厂商预设"), { target: { value: "anthropic" } });
    const apiSel = screen.getByLabelText("API 格式") as HTMLSelectElement;
    expect(apiSel.value).toBe("anthropic-messages");
    expect(document.querySelector(".model-row code")).toHaveTextContent("claude-haiku-4-5");
  });
});

describe("Providers：分区页结构（样式对齐 Wa-PiAgent）", () => {
  test(".set-head 常驻主按钮（表单开合不消失）；用量明细收进 details；表单用 .set-field", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/providers") return Promise.resolve([provider]);
      if (path === "/providers/usage") return Promise.resolve({ operator: "lixb", totals: { inTok: 1500, outTok: 2500, ms: 4000 }, byModel: { "glm-5.4": { inTok: 1000, outTok: 2000, runs: 2 } }, recent: [{ at: "2026-12-10T09:00:00.000Z", model: "glm-5.4", inTok: 500, outTok: 800, ms: 1200 }] });
      return Promise.resolve({});
    });
    render(<Providers onError={vi.fn()} />);
    await screen.findByText(/上次测试/);
    expect(document.querySelector(".set-head>strong")).toHaveTextContent("AI 供应商");
    const cta = document.querySelector(".set-head-actions button.primary") as HTMLButtonElement;
    expect(cta).toHaveTextContent("+ 新增供应商");
    expect(document.querySelector(".usage-totals")).toBeInTheDocument(); // 总数常驻
    expect(document.querySelector(".usage-recent>summary")).toHaveTextContent("用量明细"); // 明细折叠
    fireEvent.click(cta);
    const modal = document.querySelector(".modal.provider-modal"); // P3 弹窗化：内联表单壳换成通用 Modal
    expect(modal).toBeInTheDocument();
    expect(modal!.querySelector(".modal-head strong")).toHaveTextContent("新增供应商");
    expect(document.querySelector(".set-head-actions button.primary")).toBe(cta); // 弹窗开着主按钮仍在
    expect(document.querySelector(".provider-form-body label.set-field")).not.toBeNull(); // label 上置
  });

  test("卡片操作收纳：常驻 连接测试/编辑，其余入 ⋯ 菜单（删除为 .danger-btn）；notice 缩为一句", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/providers") return Promise.resolve([{ ...provider, custom: true }]);
      if (path === "/providers/usage") return Promise.resolve(null); // 无用量数据 → 不渲染用量卡
      return Promise.resolve({});
    });
    render(<Providers onError={vi.fn()} />);
    await screen.findByText(/上次测试/);
    expect(screen.getByText("连接测试")).toBeInTheDocument();
    expect(screen.getByText("编辑")).toBeInTheDocument();
    const menu = document.querySelector(".provider-card .card-menu");
    expect(menu).not.toBeNull();
    expect(menu!.textContent).toContain("获取模型");
    expect(menu!.textContent).toContain("设为默认 Provider");
    expect(menu!.querySelector(".danger-btn")).toHaveTextContent("删除");
    expect(screen.queryByText(/密钥写入本人 auth 文件/)).toBeNull(); // 实现细节进 title，不再平铺
    expect(document.querySelector(".notice p")).toHaveTextContent("密钥只写不显");
  });
});

describe("Providers：新增/编辑弹窗（P3 弹窗化 + 获取模型）", () => {
  test("① 点「新增供应商」出现弹窗（标题正确，焦点落第一个输入框）", async () => {
    render(<Providers onError={vi.fn()} />);
    fireEvent.click(await screen.findByText("+ 新增供应商"));
    expect(document.querySelector(".modal .modal-head strong")).toHaveTextContent("新增供应商");
    expect(document.activeElement).toBe(screen.getByPlaceholderText("如：zhipu-glm"));
    expect(screen.getByText("取消")).toBeInTheDocument(); // 底部：取消（幽灵）+ 保存（主钮）
    expect(document.querySelector(".modal .primary")).toHaveTextContent("保存");
  });

  test("① 点卡片「编辑」出现弹窗「编辑供应商 · zai」，名称锁定", async () => {
    render(<Providers onError={vi.fn()} />);
    await screen.findByText(/上次测试/);
    fireEvent.click(screen.getByText("编辑"));
    expect(document.querySelector(".modal .modal-head strong")).toHaveTextContent("编辑供应商 · zai");
    expect(screen.getByPlaceholderText("如：zhipu-glm")).toBeDisabled();
  });

  test("② 弹窗内「获取模型」以表单值调 /providers/discover，与手工模型合并去重", async () => {
    apiMock.mockImplementation((path: string, body?: any) => {
      if (path === "/providers" && body === undefined) return Promise.resolve([provider]);
      if (path === "/providers/usage") return Promise.resolve(null);
      if (path === "/providers/catalog") return Promise.resolve([]);
      if (path === "/providers/presets") return Promise.resolve(presets);
      if (path === "/settings") return Promise.resolve({ defaultProvider: "", defaultModel: "" });
      if (path === "/providers/discover") return Promise.resolve({ baseUrl: "https://api.example.com/v1", models: ["glm-5.4", "glm-5.2"] });
      return Promise.resolve({});
    });
    render(<Providers onError={vi.fn()} />);
    fireEvent.click(await screen.findByText("+ 新增供应商"));
    const modal = within(document.querySelector(".modal") as HTMLElement);
    fireEvent.change(screen.getByPlaceholderText("https://api.example.com/v1"), { target: { value: "https://api.example.com/v1/" } });
    fireEvent.change(screen.getByPlaceholderText("输入 API Key"), { target: { value: "sk-test" } });
    fireEvent.change(screen.getByPlaceholderText("输入模型 ID，如 gpt-5.6"), { target: { value: "glm-5.4" } });
    fireEvent.click(screen.getByText("+ 添加模型"));
    expect(document.querySelectorAll(".model-row").length).toBe(1); // 手工添加保留
    fireEvent.click(modal.getByText("获取模型"));
    expect(modal.getByText("获取中…")).toBeInTheDocument(); // 加载态
    await vi.waitFor(() => {
      const call = apiMock.mock.calls.find(([p]) => p === "/providers/discover");
      expect(call?.[1]).toEqual({ baseUrl: "https://api.example.com/v1/", apiKey: "sk-test", api: "openai-completions" });
    });
    await vi.waitFor(() => expect(modal.queryByText("获取中…")).toBeNull());
    const rows = [...document.querySelectorAll(".model-row code")].map((x) => x.textContent);
    expect(rows).toEqual(["glm-5.4", "glm-5.2"]); // 合并去重：手工那条保留且不重复
  });

  test("② Base URL 为空点「获取模型」→ 弹窗内提示，不发请求", async () => {
    render(<Providers onError={vi.fn()} />);
    fireEvent.click(await screen.findByText("+ 新增供应商"));
    fireEvent.click(within(document.querySelector(".modal") as HTMLElement).getByText("获取模型"));
    expect(screen.getByRole("alert")).toHaveTextContent("Base URL");
    expect(apiMock.mock.calls.some(([p]) => p === "/providers/discover")).toBe(false);
  });

  test("② 获取模型失败 → 错误留在弹窗内（role=alert），不弹全局错误", async () => {
    apiMock.mockImplementation((path: string, body?: any) => {
      if (path === "/providers" && body === undefined) return Promise.resolve([provider]);
      if (path === "/providers/usage") return Promise.resolve(null);
      if (path === "/providers/catalog") return Promise.resolve([]);
      if (path === "/providers/presets") return Promise.resolve(presets);
      if (path === "/settings") return Promise.resolve({ defaultProvider: "", defaultModel: "" });
      if (path === "/providers/discover") return Promise.reject(new Error("获取模型失败：HTTP 401"));
      return Promise.resolve({});
    });
    const onErr = vi.fn();
    render(<Providers onError={onErr} />);
    fireEvent.click(await screen.findByText("+ 新增供应商"));
    fireEvent.change(screen.getByPlaceholderText("https://api.example.com/v1"), { target: { value: "https://x/v1" } });
    fireEvent.click(within(document.querySelector(".modal") as HTMLElement).getByText("获取模型"));
    await vi.waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("HTTP 401"));
    expect(document.querySelector(".modal")).toBeInTheDocument(); // 弹窗还在
    expect(onErr).not.toHaveBeenCalled();
  });

  test("③ 保存走原接口（POST /providers），成功后弹窗关闭并刷新列表", async () => {
    render(<Providers onError={vi.fn()} />);
    fireEvent.click(await screen.findByText("+ 新增供应商"));
    fireEvent.change(screen.getByPlaceholderText("如：zhipu-glm"), { target: { value: "glm-custom" } });
    fireEvent.change(screen.getByPlaceholderText("https://api.example.com/v1"), { target: { value: "https://x/v1" } });
    fireEvent.change(screen.getByPlaceholderText("输入 API Key"), { target: { value: "sk-1" } });
    fireEvent.change(screen.getByPlaceholderText("输入模型 ID，如 gpt-5.6"), { target: { value: "m-1" } });
    fireEvent.click(screen.getByText("+ 添加模型"));
    fireEvent.click(screen.getByText("保存"));
    await vi.waitFor(() => {
      const call = apiMock.mock.calls.find(([p, b]) => p === "/providers" && b && (b as any).name === "glm-custom");
      expect(call?.[1]).toEqual({ name: "glm-custom", baseUrl: "https://x/v1", api: "openai-completions", models: [{ id: "m-1" }], apiKey: "sk-1" });
    });
    await vi.waitFor(() => expect(document.querySelector(".modal")).toBeNull()); // 成功后关闭
    expect(apiMock.mock.calls.filter(([p, b]) => p === "/providers" && b === undefined).length).toBeGreaterThanOrEqual(2); // 列表刷新
  });

  test("③ 保存失败 → 错误留在弹窗内，弹窗不关，不发全局错误", async () => {
    apiMock.mockImplementation((path: string, body?: any) => {
      if (path === "/providers" && body === undefined) return Promise.resolve([provider]);
      if (path === "/providers" && body?.name === "boom") return Promise.reject(new Error("名称已存在"));
      if (path === "/providers/usage") return Promise.resolve(null);
      if (path === "/providers/catalog") return Promise.resolve([]);
      if (path === "/providers/presets") return Promise.resolve(presets);
      if (path === "/settings") return Promise.resolve({ defaultProvider: "", defaultModel: "" });
      return Promise.resolve({});
    });
    const onErr = vi.fn();
    render(<Providers onError={onErr} />);
    fireEvent.click(await screen.findByText("+ 新增供应商"));
    fireEvent.change(screen.getByPlaceholderText("如：zhipu-glm"), { target: { value: "boom" } });
    fireEvent.change(screen.getByPlaceholderText("https://api.example.com/v1"), { target: { value: "https://x/v1" } });
    fireEvent.change(screen.getByPlaceholderText("输入 API Key"), { target: { value: "sk-1" } });
    fireEvent.change(screen.getByPlaceholderText("输入模型 ID，如 gpt-5.6"), { target: { value: "m-1" } });
    fireEvent.click(screen.getByText("+ 添加模型"));
    fireEvent.click(screen.getByText("保存"));
    await vi.waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("名称已存在"));
    expect(document.querySelector(".modal")).toBeInTheDocument();
    expect(onErr).not.toHaveBeenCalled();
  });
});
