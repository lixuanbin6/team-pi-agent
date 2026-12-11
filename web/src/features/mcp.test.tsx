// McpPanel.test.tsx — GOVERNANCE G7「插件与连接器」UI
// ① 插件列表渲染（来源/版本/授权角色标签/启用开关名） ② 安装流：source → 确认卡（工具清单+敏感面）→ 授权
// ③ 连接器表单：新增保存载荷（path/testUrl/env/envValues） ④ 工具预览 Modal
// 网络层桩：mock ../api 按 path 分发（全部 resolve——vi.fn rejected promise 在 vitest5 计未处理拒绝）。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { McpPanel } from "./mcp";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args), base: "/api" }));

const plugin = {
  name: "pi-plugin-jira", source: "npm:pi-plugin-jira@1.2.0", channel: "npm", version: "1.2.0",
  entry: "index.ts", tools: ["jira_search", "jira_comment"], grantedRoles: ["developer"], enabled: true,
  effectiveRoles: ["developer", "reviewer"], connector: "plugin:pi-plugin-jira",
  scope: "all" as const, compat: { status: "compat" as const, detail: "兼容：@earendil-works/pi-coding-agent@^1.8.0 vs 内核 v1.8.0" }, sensitiveTools: [] as string[],
};

beforeEach(() => {
  apiMock.mockReset();
  apiMock.mockImplementation((path: string, body?: unknown, opts?: { method?: string }) => {
    const method = opts?.method ?? (body !== undefined ? "POST" : "GET");
    if (path === "/plugins") return Promise.resolve({ plugins: [plugin] });
    if (path === "/mcp") return Promise.resolve([
      { name: "dbx", path: "_shared/extensions/dbx.ts", enabled: true, env: "DBX_TOKEN", envReady: true },
      { name: "plugin:pi-plugin-jira", path: "extensions-dynamic/pi-plugin-jira/index.ts", enabled: true },
    ]);
    if (path === "/mcp/servers" && method === "GET") return Promise.resolve({ servers: [
      { name: "dbx", path: "_shared/extensions/dbx.ts", enabled: true, env: "DBX_TOKEN", envValues: { DBX_TOKEN: "***ab12" }, masked: true },
    ] });
    if (path === "/mcp/servers" && method === "DELETE") return Promise.resolve({ ok: true, removed: { name: "x" } });
    if (path === "/roles") return Promise.resolve({ developer: {}, reviewer: {}, analyst: {} });
    if (path === "/apitest") return Promise.resolve({ cfg: null, credReady: false });
    if (path === "/plugins/install") return Promise.resolve({
      ok: true, plugin: { ...plugin, name: "pi-plugin-new", grantedRoles: [], effectiveRoles: [] },
      sensitive: ["声明 bash 工具（任意命令执行面）", "声明 dbx 工具（数据库访问面）"], scanned: true, note: "已安装并登记到当前工作区（新会话生效）。",
    });
    if (path === "/plugins/authorize") return Promise.resolve({ ok: true, rebuilt: ["developer"] });
    if (path === "/mcp/toggle") return Promise.resolve({ reloadedSessions: 2 });
    if (path === "/mcp/test") return Promise.resolve({ ok: true, message: "连通" });
    if (path === "/mcp/servers/pi-plugin-x/tools" || path.startsWith("/mcp/servers/dbx/tools")) {
      if (path.includes("dbx")) return Promise.resolve({ ok: true, message: "2 个工具", tools: [{ name: "dbx_query", description: "跑 SQL" }, { name: "dbx_tables" }] });
    }
    return Promise.resolve({ ok: true });
  });
});

describe("McpPanel（插件与连接器）", () => {
  test("插件列表：来源/版本/授权角色标签/启用开关在场；工具清单可展开", async () => {
    render(<McpPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(screen.getByText("pi-plugin-jira")).toBeInTheDocument());
    expect(screen.getByText("npm:pi-plugin-jira@1.2.0")).toBeInTheDocument();
    expect(screen.getByText("v1.2.0")).toBeInTheDocument();
    expect(screen.getByText("developer", { selector: ".plug-role-tag" })).toBeInTheDocument();
    expect(screen.getByText("reviewer", { selector: ".plug-role-tag" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "pi-plugin-jira 启用开关" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /工具清单（2）/ }));
    expect(screen.getByText("jira_search")).toBeInTheDocument();
    expect(screen.getByText("jira_comment")).toBeInTheDocument();
  });

  test("安装流：source → 确认卡预览工具清单与敏感面 → 授权走 /plugins/authorize", async () => {
    const onError = vi.fn();
    render(<McpPanel onError={onError} />);
    fireEvent.click(await screen.findByRole("button", { name: "+ 安装插件" }));
    fireEvent.change(screen.getByLabelText("插件来源"), { target: { value: "npm:pi-plugin-new" } });
    fireEvent.click(screen.getByRole("button", { name: "安装并预览" }));
    await vi.waitFor(() => expect(screen.getByText("pi-plugin-new")).toBeInTheDocument());
    // 确认卡：工具清单 + 敏感面 + note
    expect(screen.getByText("jira_search")).toBeInTheDocument();
    expect(screen.getByText("声明 bash 工具（任意命令执行面）")).toBeInTheDocument();
    expect(screen.getByText("已安装并登记到当前工作区（新会话生效）。")).toBeInTheDocument();
    // 授权：勾 analyst → 提交
    fireEvent.click(screen.getByRole("checkbox", { name: "analyst" }));
    fireEvent.click(screen.getByRole("button", { name: /按勾选授权并完成/ }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/plugins/authorize", { name: "pi-plugin-new", roles: ["analyst"] }));
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("授权完成"), "info");
  });

  test("连接器表单：新增保存载荷带 path/testUrl/env/envValues；工具预览 Modal 渲染", async () => {
    render(<McpPanel onError={vi.fn()} />);
    // 既有 dbx 行 + 工具预览
    await vi.waitFor(() => expect(screen.getByText("dbx")).toBeInTheDocument());
    expect(screen.getByText("DBX_TOKEN=***ab12")).toBeInTheDocument(); // 脱敏回显
    fireEvent.click(screen.getByRole("button", { name: "工具预览" }));
    await vi.waitFor(() => expect(screen.getByText("dbx_query")).toBeInTheDocument());
    expect(screen.getByText("跑 SQL")).toBeInTheDocument();
    fireEvent.click(screen.getByText("关闭", { selector: "button.confirm-ok" }));

    // 新增表单
    fireEvent.click(screen.getByRole("button", { name: "+ 新增连接器" }));
    fireEvent.change(screen.getByLabelText("连接器名称"), { target: { value: "yunxiao" } });
    fireEvent.change(screen.getByLabelText("testUrl"), { target: { value: "https://mcp.devx.com/mcp" } });
    fireEvent.change(screen.getByLabelText("env 变量名"), { target: { value: "YUNXIAO_TOKEN" } });
    fireEvent.click(screen.getByRole("button", { name: "+ 加一条凭据" }));
    fireEvent.change(screen.getByLabelText("凭据键 1"), { target: { value: "YUNXIAO_TOKEN" } });
    fireEvent.change(screen.getByLabelText("凭据值 1"), { target: { value: "secret-9" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/mcp/servers", {
      name: "yunxiao", testUrl: "https://mcp.devx.com/mcp", enabled: true, env: "YUNXIAO_TOKEN",
      envValues: { YUNXIAO_TOKEN: "secret-9" },
    }));
  });

  // Wa 对齐样板断言：分区骨架 .set-head（标题+右侧主操作槽）与空状态 .set-empty；技术细节降为 title 提示
  test("Wa 骨架：set-head 主操作置顶右侧 + 空列表渲染 set-empty + 括注降为 title；安装弹窗标题无括注（细节进 title）", async () => {
    apiMock.mockImplementation((path: string, body?: unknown, opts?: { method?: string }) => {
      const method = opts?.method ?? (body !== undefined ? "POST" : "GET");
      if (path === "/plugins") return Promise.resolve({ plugins: [] });
      if (path === "/mcp") return Promise.resolve([]);
      if (path === "/mcp/servers" && method === "GET") return Promise.resolve({ servers: [] });
      if (path === "/roles") return Promise.resolve({});
      if (path === "/apitest") return Promise.resolve({ cfg: null, credReady: false });
      return Promise.resolve({ ok: true });
    });
    const { container } = render(<McpPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(container.querySelectorAll(".set-head")).toHaveLength(2));
    const heads = container.querySelectorAll(".set-head");
    expect(heads[0]).toHaveTextContent("插件");
    expect(heads[0].querySelector(".set-head-actions button.primary")).toHaveTextContent("+ 安装插件");
    expect(heads[1]).toHaveTextContent("连接器");
    expect(heads[1].querySelector(".set-head-actions button.primary")).toHaveTextContent("+ 新增连接器");
    // 技术括注不在可见文案里，降为 set-hint 的 title 提示
    expect(heads[0].querySelector(".set-hint")?.getAttribute("title")).toContain("供应链闸门");
    const empties = container.querySelectorAll(".set-empty");
    expect(empties).toHaveLength(2);
    expect(empties[0]).toHaveTextContent("还没有插件");
    expect(empties[1]).toHaveTextContent("还没有连接器");
    // 安装弹窗标题：括注去掉，细节进 title
    fireEvent.click(heads[0].querySelector(".set-head-actions button.primary")!);
    const modal = await screen.findByRole("dialog", { name: "安装插件" });
    expect(modal.querySelector(".modal-head strong")?.textContent).toBe("安装插件");
    expect(modal.querySelector(".modal-head strong")?.getAttribute("title")).toContain("包名校验");
  });

  // PC-2 #1/#2/#3：加载失败标红（连败自动停用提示）+ 兼容 pill + 仅当前工作区标记与推广动作
  test("插件行：加载失败标红摘要与自动停用提示；不适配/兼容 pill；仅当前工作区可推广", async () => {
    const onError = vi.fn();
    apiMock.mockImplementation((path: string) => {
      if (path === "/plugins") return Promise.resolve({
        plugins: [{
          ...plugin, compat: { status: "incompatible" as const, detail: "不适配：@earendil-works/pi-coding-agent@^2.0.0 与内核 v1.8.0 不匹配" }, scope: "workspace" as const,
          loadError: { name: "pi-plugin-jira", message: "SyntaxError: unexpected end", at: "2026-12-11T03:00:00Z", count: 3, autoDisabled: true },
        }],
        loadErrors: { "pi-plugin-jira": { name: "pi-plugin-jira", message: "SyntaxError: unexpected end", at: "2026-12-11T03:00:00Z", count: 3, autoDisabled: true } },
      });
      if (path === "/plugins/promote") return Promise.resolve({ ok: true, name: "pi-plugin-jira", scope: "all", updated: 3 });
      if (path === "/plugins/enable") return Promise.resolve({ ok: true, plugin: { ...plugin, enabled: true, loadError: undefined } });
      return Promise.resolve({ ok: true });
    });
    render(<McpPanel onError={onError} />);
    await vi.waitFor(() => expect(screen.getByText("pi-plugin-jira")).toBeInTheDocument());
    expect(screen.getByText("不适配")).toBeInTheDocument();
    expect(screen.getByText(/连续 3 次加载失败，已自动停用/)).toBeInTheDocument();
    expect(screen.getByText("SyntaxError: unexpected end")).toBeInTheDocument();
    expect(screen.getByText("仅当前工作区")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "推广到全部工作区" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/plugins/promote", { name: "pi-plugin-jira" }));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining("已推广到全部工作区"), "info"));
  });

  // PC-2 #1 恢复入口：连败自动停用后「重新启用」接 POST /plugins/enable（红块内 + 行动作双入口）
  test("重新启用按钮接 /plugins/enable；停用态行动作也提供重新启用", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/plugins") return Promise.resolve({
        plugins: [{ ...plugin, enabled: false, loadError: { name: "pi-plugin-jira", message: "boom", at: "2026-12-11T03:00:00Z", count: 3, autoDisabled: true } }],
        loadErrors: { "pi-plugin-jira": { name: "pi-plugin-jira", message: "boom", at: "2026-12-11T03:00:00Z", count: 3, autoDisabled: true } },
      });
      if (path === "/plugins/enable") return Promise.resolve({ ok: true, plugin: { ...plugin, enabled: true } });
      return Promise.resolve({ ok: true });
    });
    const onError = vi.fn();
    render(<McpPanel onError={onError} />);
    await vi.waitFor(() => expect(screen.getByText("pi-plugin-jira")).toBeInTheDocument());
    const btns = screen.getAllByRole("button", { name: "重新启用" });
    expect(btns.length).toBe(2); // 红块内 + 行动作各一个
    fireEvent.click(btns[0]);
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/plugins/enable", { name: "pi-plugin-jira" }));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining("已重新启用"), "info"));
  });

  // PC-2 #3/#2：安装作用域默认全部工作区、可选仅当前；确认卡显示兼容结论与敏感工具逐次确认标记
  test("安装流：scope 单选（默认全部/可仅当前）进请求体；确认卡带兼容结论 + 敏感工具标记", async () => {
    apiMock.mockImplementation((path: string, body?: unknown) => {
      if (path === "/plugins/install") return Promise.resolve({
        ok: true,
        plugin: { ...plugin, name: "pi-plugin-new", grantedRoles: [], effectiveRoles: [], compat: { status: "compat" as const, detail: "兼容：peer ^1.8.0 vs 内核 v1.8.0" } },
        sensitive: ["process 执行"], sensitiveTools: ["jira_search"], scanned: true, note: "已安装并登记到全部工作区（新会话生效）。",
      });
      if (path === "/plugins/authorize") return Promise.resolve({ ok: true, rebuilt: [] });
      return Promise.resolve({ ok: true });
    });
    render(<McpPanel onError={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "+ 安装插件" }));
    // 默认选中「全部工作区」
    expect(screen.getByRole("radio", { name: /全部工作区/ })).toBeChecked();
    fireEvent.change(screen.getByLabelText("插件来源"), { target: { value: "npm:pi-plugin-new" } });
    fireEvent.click(screen.getByRole("button", { name: "安装并预览" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/plugins/install", { source: "npm:pi-plugin-new", scope: "all" }));
    await vi.waitFor(() => expect(screen.getByText("pi-plugin-new")).toBeInTheDocument());
    expect(screen.getByText("兼容")).toBeInTheDocument(); // 确认卡兼容 pill
    expect(screen.getByText(/兼容比对：兼容：/)).toBeInTheDocument();
    expect(screen.getByText("调用需确认")).toBeInTheDocument(); // 敏感工具逐次确认标记
    // 授权提交不带敏感字段（默认 ask 由后端落 roles.json）
    fireEvent.click(screen.getByRole("button", { name: /按勾选授权并完成/ }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/plugins/authorize", { name: "pi-plugin-new", roles: [] }));
    // 再开一次弹窗选「仅当前工作区」
    fireEvent.click(await screen.findByRole("button", { name: "+ 安装插件" }));
    fireEvent.click(screen.getByRole("radio", { name: /仅当前工作区/ }));
    fireEvent.change(screen.getByLabelText("插件来源"), { target: { value: "npm:pi-plugin-new" } });
    fireEvent.click(screen.getByRole("button", { name: "安装并预览" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/plugins/install", { source: "npm:pi-plugin-new", scope: "workspace" }));
  });
});
