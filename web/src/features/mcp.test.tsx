// mcp.test.tsx — GOVERNANCE G7「插件与连接器」UI（插件已拆为独立菜单 PluginsPanel，#/plugins 直达；McpPanel 只留连接器）
// ① 插件列表渲染（来源/版本/授权角色标签/启用开关名） ② 安装流：source → 确认卡（工具清单+敏感面）→ 授权
// ③ 连接器表单：新增保存载荷（path/testUrl/env/envValues） ④ 工具预览 Modal
// 网络层桩：mock ../api 按 path 分发（全部 resolve——vi.fn rejected promise 在 vitest5 计未处理拒绝）。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { StrictMode } from "react";
import { McpPanel, PluginsPanel } from "./mcp";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args), base: "/api" }));
// 危险操作确认桩：默认 false（拦截卸载/删除），用例内可翻 true
const uiConfirmMock = vi.fn();
vi.mock("../ui", () => ({ uiConfirm: (...a: unknown[]) => uiConfirmMock(...a) }));

const plugin = {
  name: "pi-plugin-jira", source: "npm:pi-plugin-jira@1.2.0", channel: "npm", version: "1.2.0",
  entry: "index.ts", tools: ["jira_search", "jira_comment"], grantedRoles: ["developer"], enabled: true,
  effectiveRoles: ["developer", "reviewer"], connector: "plugin:pi-plugin-jira",
  scope: "all" as const, compat: { status: "compat" as const, detail: "兼容：@earendil-works/pi-coding-agent@^1.8.0 vs 内核 v1.8.0" }, sensitiveTools: [] as string[],
};

beforeEach(() => {
  apiMock.mockReset();
  uiConfirmMock.mockReset().mockResolvedValue(false);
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

describe("PluginsPanel / McpPanel（插件与连接器）", () => {
  test("插件列表：来源/版本/授权角色标签/启用开关在场；工具清单可展开", async () => {
    render(<PluginsPanel onError={vi.fn()} />);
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
    render(<PluginsPanel onError={onError} />);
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
      envValues: { YUNXIAO_TOKEN: "secret-9" }, roles: [], // 空 = 全部角色生效（后端规范化回缺省）
    }));
  });

  // PC-3（4.9）连接器生效角色：卡片角色 pill；编辑回显当前限制并可改选；新增默认空 = 全部角色（文案明确）
  test("连接器生效角色多选：卡片显当前角色；编辑回显可改选保存；新增默认不勾 = 全部角色", async () => {
    apiMock.mockImplementation((path: string, body?: unknown, opts?: { method?: string }) => {
      const method = opts?.method ?? (body !== undefined ? "POST" : "GET");
      if (path === "/plugins") return Promise.resolve({ plugins: [], curated: [] });
      if (path === "/mcp") return Promise.resolve([]);
      if (path === "/mcp/servers" && method === "GET") return Promise.resolve({ servers: [
        { name: "dbx", path: "_shared/extensions/dbx.ts", enabled: true, roles: ["developer"] },
        { name: "nacos", testUrl: "https://nacos.example.com/mcp", enabled: true },
      ] });
      if (path === "/roles") return Promise.resolve({ developer: {}, reviewer: {}, analyst: {} });
      if (path === "/apitest") return Promise.resolve({ cfg: null, credReady: false });
      return Promise.resolve({ ok: true });
    });
    const { container } = render(<McpPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(screen.getByText("dbx")).toBeInTheDocument());
    // 已有限制的连接器：卡片显当前角色 pill
    const dbxCard = screen.getByText("dbx").closest("article")!;
    expect(screen.getByText("角色：developer", { selector: ".pill" })).toBeInTheDocument();
    expect(dbxCard.textContent).toContain("角色：developer");
    // 编辑：回显当前限制（developer 已勾）；改选 analyst 后保存载荷透传 roles
    fireEvent.click(dbxCard.querySelector(".card-menu>summary")!);
    fireEvent.click([...dbxCard.querySelectorAll(".card-menu-pop button")].find((b) => b.textContent === "编辑")!);
    const modal = await screen.findByRole("dialog", { name: "编辑连接器 dbx" });
    expect(modal.textContent).toContain("不勾 = 全部角色生效");
    expect(screen.getByRole("checkbox", { name: "developer" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "reviewer" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: "analyst" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/mcp/servers", expect.objectContaining({ name: "dbx", roles: ["developer", "analyst"] })));
    // 新增：默认不勾 = 全部角色生效 → 保存载荷 roles: []
    fireEvent.click(await screen.findByRole("button", { name: "+ 新增连接器" }));
    expect(screen.getByRole("checkbox", { name: "developer" })).not.toBeChecked();
    fireEvent.change(screen.getByLabelText("连接器名称"), { target: { value: "bare-mcp" } });
    fireEvent.change(screen.getByLabelText("testUrl"), { target: { value: "https://bare.example.com/mcp" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/mcp/servers", expect.objectContaining({ name: "bare-mcp", roles: [] })));
    expect(container.querySelectorAll(".plug-check-row").length).toBeGreaterThan(0); // 复用插件授权多选交互
  });

  // PC-4 精选一键安装：StrictMode 双 effect 不并发重装（ref 守卫）；裸 npm spec（无 npm: 前缀）也判已安装
  test("精选一键安装 StrictMode 只发一次 /plugins/install；裸 spec 来源判已安装态", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/plugins") return Promise.resolve({
        plugins: [{ ...plugin, name: "pi-token-speed", source: "pi-token-speed@0.3.1", tools: [], connector: "plugin:pi-token-speed" }], // 裸 spec（无 npm: 前缀）
        curated: [
          { pkg: "pi-web-search", name: "联网搜索", category: "联网", blurb: "b1", suggestRoles: [] },
          { pkg: "pi-token-speed", name: "生成速度", category: "界面", blurb: "b2", suggestRoles: [] },
        ],
      });
      if (path === "/mcp") return Promise.resolve([]);
      if (path === "/mcp/servers") return Promise.resolve({ servers: [] });
      if (path === "/roles") return Promise.resolve({ developer: {} });
      if (path === "/apitest") return Promise.resolve({ cfg: null, credReady: false });
      if (path === "/plugins/install") return new Promise((res) => setTimeout(() => res({
        ok: true, plugin: { ...plugin, name: "pi-web-search", source: "npm:pi-web-search", tools: [], grantedRoles: [], effectiveRoles: [] },
        sensitive: [], sensitiveTools: [], scanned: true, note: "n",
      }), 30)); // 延迟 resolve：若双触发两请求都在断言前发出
      return Promise.resolve({ ok: true });
    });
    render(<StrictMode><PluginsPanel onError={vi.fn()} /></StrictMode>);
    // 裸 spec 已安装态（curatedInstalled 裸 npm spec 补配）
    await vi.waitFor(() => expect(screen.getByText("建议清单，可调")).toBeInTheDocument());
    const doneCard = screen.getByText("生成速度").closest("article")!;
    expect(doneCard).toHaveClass("installed");
    expect(screen.queryByRole("button", { name: "一键安装 生成速度" })).toBeNull();
    // StrictMode 下 effect 双触发：一键安装只发一次请求
    fireEvent.click(screen.getByRole("button", { name: "一键安装 联网搜索" }));
    await vi.waitFor(() => expect(screen.getByText("pi-web-search")).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 50)); // 等潜在双发落网
    expect(apiMock.mock.calls.filter((c) => c[0] === "/plugins/install")).toHaveLength(1);
  });

  // Wa 对齐样板断言：拆分后各面板一个 .set-head（标题+右侧主操作槽）与空状态 .set-empty；技术细节降为 title 提示
  test("Wa 骨架：PluginsPanel 单 set-head（插件+安装）；McpPanel 单 set-head（连接器+新增）且不再含插件卡", async () => {
    apiMock.mockImplementation((path: string, body?: unknown, opts?: { method?: string }) => {
      const method = opts?.method ?? (body !== undefined ? "POST" : "GET");
      if (path === "/plugins") return Promise.resolve({ plugins: [] });
      if (path === "/mcp") return Promise.resolve([]);
      if (path === "/mcp/servers" && method === "GET") return Promise.resolve({ servers: [] });
      if (path === "/roles") return Promise.resolve({});
      if (path === "/apitest") return Promise.resolve({ cfg: null, credReady: false });
      return Promise.resolve({ ok: true });
    });
    // 插件页（#/plugins）：单 set-head + 空态 + notice 供应链语义
    const p = render(<PluginsPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(p.container.querySelectorAll(".set-head")).toHaveLength(1));
    const pHead = p.container.querySelector(".set-head")!;
    expect(pHead).toHaveTextContent("插件");
    expect(pHead.querySelector(".set-head-actions button.primary")).toHaveTextContent("+ 安装插件");
    // 技术括注不在可见文案里，降为 set-hint 的 title 提示
    expect(pHead.querySelector(".set-hint")?.getAttribute("title")).toContain("供应链闸门");
    expect(p.container.querySelectorAll(".set-empty")).toHaveLength(1);
    expect(p.container.querySelector(".set-empty")).toHaveTextContent("还没有插件");
    expect(p.container.querySelector(".notice")!.textContent).toContain("供应链闸门");
    // 安装弹窗标题：括注去掉，细节进 title
    fireEvent.click(pHead.querySelector(".set-head-actions button.primary")!);
    const modal = await screen.findByRole("dialog", { name: "安装插件" });
    expect(modal.querySelector(".modal-head strong")?.textContent).toBe("安装插件");
    expect(modal.querySelector(".modal-head strong")?.getAttribute("title")).toContain("包名校验");
    p.unmount();

    // MCP 页（#/mcp）：单 set-head（连接器）+ 空态 + 拆分后不再出现插件区
    const m = render(<McpPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(m.container.querySelectorAll(".set-head")).toHaveLength(1));
    const mHead = m.container.querySelector(".set-head")!;
    expect(mHead).toHaveTextContent("连接器");
    expect(mHead.querySelector(".set-head-actions button.primary")).toHaveTextContent("+ 新增连接器");
    expect(m.container.querySelectorAll(".set-empty")).toHaveLength(1);
    expect(m.container.querySelector(".set-empty")).toHaveTextContent("还没有连接器");
    expect(screen.queryAllByText("+ 安装插件")).toHaveLength(0); // 插件卡/安装入口归 PluginsPanel
    expect(m.container.querySelectorAll(".plug-card")).toHaveLength(0);
    expect(m.container.querySelector(".notice")!.textContent).toContain("连接器");
  });

  // 拆分边界：#/plugins 独立菜单后 McpPanel 只剩连接器；PluginsPanel 只剩插件
  test("拆分边界：McpPanel 无插件卡与安装入口；PluginsPanel 无连接器管理入口", async () => {
    const m = render(<McpPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(screen.getByText("dbx")).toBeInTheDocument());
    expect(screen.queryByText("+ 安装插件")).toBeNull();
    expect(m.container.querySelectorAll(".plug-card")).toHaveLength(0);
    expect(m.container.querySelectorAll(".set-toolbar")).toHaveLength(0); // 插件工具条（检查更新）随插件区迁走
    m.unmount();
    render(<PluginsPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(screen.getByText("pi-plugin-jira")).toBeInTheDocument());
    expect(screen.queryByText("+ 新增连接器")).toBeNull();
    expect(screen.queryByText("连接测试")).toBeNull();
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
    render(<PluginsPanel onError={onError} />);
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
    render(<PluginsPanel onError={onError} />);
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
        plugin: { ...plugin, name: "pi-plugin-new", grantedRoles: [], effectiveRoles: [], compat: { status: "compat" as const, detail: "兼容：@earendil-works/pi-coding-agent@^1.8.0 vs 内核 v1.8.0" } },
        sensitive: ["process 执行"], sensitiveTools: ["jira_search"], scanned: true, note: "已安装并登记到全部工作区（新会话生效）。",
      });
      if (path === "/plugins/authorize") return Promise.resolve({ ok: true, rebuilt: [] });
      return Promise.resolve({ ok: true });
    });
    render(<PluginsPanel onError={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "+ 安装插件" }));
    // 默认选中「全部工作区」
    expect(screen.getByRole("radio", { name: /全部工作区/ })).toBeChecked();
    fireEvent.change(screen.getByLabelText("插件来源"), { target: { value: "npm:pi-plugin-new" } });
    fireEvent.click(screen.getByRole("button", { name: "安装并预览" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/plugins/install", { source: "npm:pi-plugin-new", scope: "all" }));
    await vi.waitFor(() => expect(screen.getByText("pi-plugin-new")).toBeInTheDocument());
    expect(screen.getByText("兼容")).toBeInTheDocument(); // 确认卡兼容 pill
    expect(screen.getByText("兼容比对：✓ 兼容（pi-coding-agent ^1.8.0）")).toBeInTheDocument(); // 兼容行一行式（内核版本进 title）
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

  // 视觉紧凑化 ①：插件卡动作从竖排全宽大按钮改为卡片底部行内 .plink；卸载保持 danger + uiConfirm
  test("插件卡行内动作：.plug-actions 横排 .plink（授权/升级/卸载），无竖排 .row-actions；卸载走 uiConfirm 拦截", async () => {
    const { container } = render(<PluginsPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(screen.getByText("pi-plugin-jira")).toBeInTheDocument());
    const actions = container.querySelector(".plug-actions");
    expect(actions).not.toBeNull();
    const auth = screen.getByRole("button", { name: "授权角色" });
    const upg = screen.getByRole("button", { name: "升级" });
    const del = screen.getByRole("button", { name: "卸载" });
    expect(auth).toHaveClass("plink");
    expect(upg).toHaveClass("plink");
    expect(del).toHaveClass("plink danger");
    for (const b of [auth, upg, del]) expect(actions!.contains(b)).toBe(true);
    expect(container.querySelectorAll(".plug-card .row-actions")).toHaveLength(0); // 不再竖排占半屏
    // 卸载 → uiConfirm(danger) 默认拒绝 → 不发卸载请求
    fireEvent.click(del);
    await vi.waitFor(() => expect(uiConfirmMock).toHaveBeenCalledWith(expect.stringContaining("卸载插件 pi-plugin-jira"), { danger: true }));
    expect(apiMock).not.toHaveBeenCalledWith("/plugins/uninstall", expect.anything());
  });

  // 视觉紧凑化 ②：授权三态判定——生效 tags > 显式单一 pill（不再同屏打架）> 未授权灰标；无工具插件加界面型标注
  test("授权三态：生效 tags / grantedRoles 非空时显式单一 pill / 双空才灰标；无工具插件标注界面型", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/plugins") return Promise.resolve({ plugins: [
        { ...plugin, name: "p-eff", grantedRoles: ["developer"], effectiveRoles: ["developer", "reviewer"], connector: "plugin:p-eff" },
        { ...plugin, name: "p-explicit", grantedRoles: ["analyst", "explorer"], effectiveRoles: [], connector: "plugin:p-explicit" },
        { ...plugin, name: "p-none", grantedRoles: [], effectiveRoles: [], connector: "plugin:p-none" },
        { ...plugin, name: "p-ui", grantedRoles: [], effectiveRoles: [], tools: [], connector: "plugin:p-ui" },
      ] });
      return Promise.resolve({ ok: true });
    });
    render(<PluginsPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(screen.getByText("p-eff")).toBeInTheDocument());
    // 生效态：角色 tags，无显式 pill
    expect(screen.getByText("developer", { selector: ".plug-role-tag" })).toBeInTheDocument();
    const effCard = screen.getByText("p-eff").closest("article")!;
    expect(effCard.textContent).not.toContain("已授权（显式）");
    // 显式态：effectiveRoles 空 + grantedRoles 非空 → 单一 pill（不出灰 pill，也不再出未授权灰标）
    const explicit = screen.getByText("已授权（显式）：analyst、explorer");
    expect(explicit).toHaveClass("pill");
    expect(explicit.getAttribute("title")).toContain("roles.json");
    expect(explicit.closest("article")!.textContent).not.toContain("未授权任何角色");
    // 双空态：灰 tag（p-none / p-ui 两卡均有）
    expect(screen.getAllByText("未授权任何角色", { selector: ".plug-role-tag.none" }).length).toBe(2);
    // 声明 0 工具 → 界面型标注（授权无实际作用）
    const uiOnly = screen.getByText("界面型插件（无工具）", { selector: ".plug-role-tag.ui-only" });
    expect(uiOnly.getAttribute("title")).toContain("授权角色无实际作用");
    expect(uiOnly.closest("article")!.textContent).toContain("p-ui");
  });

  // 视觉紧凑化 ②（兼容行）：一行式短文案，内核版本与原始范围进 title
  test("兼容行一行式：✓ 兼容（短包名 ≥范围）替代冗长叠词；detail 原文进 title", async () => {
    const { container } = render(<PluginsPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(screen.getByText("pi-plugin-jira")).toBeInTheDocument());
    const line = container.querySelector(".plug-compat-detail")!;
    expect(line.textContent).toBe("✓ 兼容（pi-coding-agent ^1.8.0）"); // 不再出现「兼容：兼容：」叠词
    expect(line.getAttribute("title")).toContain("内核 v1.8.0"); // 内核版本留在 title
  });

  // 视觉紧凑化 ④⑤：连接器卡单行动作（⋯菜单收纳低频项）+ 灯并 chips 行 + 路径降级 + 刷新并入标题行
  test("连接器卡紧凑化：conn-actions 单行（plink+⋯菜单+danger-btn 删除）；灯入 chips；刷新入 set-head-actions", async () => {
    const { container } = render(<McpPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(screen.getByText("dbx")).toBeInTheDocument());
    const card = container.querySelector("article.conn-card")!;
    // 单行动作：连接测试/工具预览 .plink 常驻；重载会话/编辑收进「⋯」；删除 .danger-btn
    const actions = card.querySelector(".conn-actions");
    expect(actions).not.toBeNull();
    const testBtn = screen.getByRole("button", { name: "连接测试" });
    const prevBtn = screen.getByRole("button", { name: "工具预览" });
    expect(testBtn).toHaveClass("plink");
    expect(prevBtn).toHaveClass("plink");
    expect(actions!.contains(testBtn)).toBe(true);
    expect(actions!.contains(prevBtn)).toBe(true);
    const pop = card.querySelector(".card-menu-pop")!;
    expect(pop.textContent).toContain("重载会话");
    expect(pop.textContent).toContain("编辑");
    // 状态灯并入 chips 行（plug-head 内），默认状态行不再独占一行（仅测试结果/缺凭据提示时才出现 conn-status）
    expect(card.querySelector(".plug-head")!.querySelector(".set-lamp")).not.toBeNull();
    expect(card.querySelector(".conn-status")).toBeNull();
    // 路径降为 .conn-path（12px --text-3），完整值进 title
    const path = card.querySelector(".conn-path")!;
    expect(path.getAttribute("title")).toContain("_shared/extensions/dbx.ts");
    fireEvent.click(pop.querySelector("button")!); // 菜单内重载会话仍可达 /mcp/reload
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/mcp/reload", {}));
    const del = screen.getByRole("button", { name: "删除" });
    expect(del).toHaveClass("danger-btn");
    uiConfirmMock.mockResolvedValue(true);
    fireEvent.click(del);
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/mcp/servers", { name: "dbx" }, { method: "DELETE" }));
    // 重载后 conn-status 仅承载测试结果（不回退到「已启用」独占一行）
    expect(card.querySelector(".conn-status")!.textContent).toContain("已重载");
    // 刷新并入连接器标题行；插件工具条（检查更新）已随插件区迁到 PluginsPanel
    const heads = container.querySelectorAll(".set-head");
    expect(heads).toHaveLength(1);
    expect(heads[0].querySelector(".set-head-actions")!.textContent).toContain("刷新");
    expect(container.querySelectorAll(".set-toolbar")).toHaveLength(0);
    // 顶部 notice：标题 + 一句话，细节在 title（拆分后为 MCP 接入语义）
    expect(container.querySelector(".notice p")!.getAttribute("title")).toContain("连接器");
  });

  // PC-4（4.10）精选目录：卡片渲染（名称/类别/一句话/推荐授权 + 建议清单可调小字）；
  // 已装包只读态（已安装，无安装按钮）；未装包一键安装 → POST /plugins/install + 确认卡按推荐授权预勾
  test("精选区：候选卡渲染与「建议清单，可调」；已装包已安装态；一键安装走 /plugins/install 并按推荐授权预勾", async () => {
    const curated = [
      { pkg: "pi-web-search", name: "联网搜索", category: "联网", blurb: "给模型接入网页搜索工具，实时查证外部资料", suggestRoles: ["developer", "common-develop"] },
      { pkg: "billion-context", name: "上下文压缩", category: "上下文", blurb: "长会话自动压缩历史，省 token 不丢关键信息", suggestRoles: [] },
      { pkg: "pi-otel", name: "可观测追踪", category: "可观测", blurb: "OpenTelemetry 埋点追踪调用链路", suggestRoles: ["pi"] },
      { pkg: "pi-token-speed", name: "生成速度", category: "界面", blurb: "界面实时显示 token 生成速率（界面型，无工具）", suggestRoles: [] },
      { pkg: "pi-background-tasks", name: "后台任务", category: "任务", blurb: "长耗时命令转后台执行（敏感面）", suggestRoles: ["developer"] },
    ];
    apiMock.mockImplementation((path: string) => {
      if (path === "/plugins") return Promise.resolve({
        plugins: [{ ...plugin, name: "pi-token-speed", source: "npm:pi-token-speed@0.3.1", tools: [], connector: "plugin:pi-token-speed" }],
        curated,
      });
      if (path === "/mcp") return Promise.resolve([]);
      if (path === "/mcp/servers") return Promise.resolve({ servers: [] });
      if (path === "/roles") return Promise.resolve({ developer: {}, reviewer: {}, analyst: {} });
      if (path === "/apitest") return Promise.resolve({ cfg: null, credReady: false });
      if (path === "/plugins/install") return Promise.resolve({
        ok: true, plugin: { ...plugin, name: "pi-web-search", source: "npm:pi-web-search", tools: ["web_search"], grantedRoles: [], effectiveRoles: [] },
        sensitive: [], sensitiveTools: [], scanned: true, note: "已安装并登记到全部工作区（新会话生效）。",
      });
      if (path === "/plugins/authorize") return Promise.resolve({ ok: true, rebuilt: [] });
      return Promise.resolve({ ok: true });
    });
    const onError = vi.fn();
    render(<PluginsPanel onError={onError} />);
    // 渲染：区块 + 顶部小字 + 五张候选卡的名称/类别/一句话/推荐授权
    await vi.waitFor(() => expect(screen.getByText("建议清单，可调")).toBeInTheDocument());
    expect(screen.getByText("联网搜索")).toBeInTheDocument();
    expect(screen.getByText("上下文压缩")).toBeInTheDocument();
    expect(screen.getByText("可观测追踪")).toBeInTheDocument();
    expect(screen.getByText("后台任务")).toBeInTheDocument();
    expect(screen.getByText("给模型接入网页搜索工具，实时查证外部资料")).toBeInTheDocument();
    expect(screen.getByText("联网", { selector: ".curated-card .pill" })).toBeInTheDocument();
    expect(screen.getByText(/推荐授权：developer、common-develop/)).toBeInTheDocument();
    expect(screen.getAllByText(/推荐授权：无工具或按需/).length).toBe(2); // billion-context + pi-token-speed
    // 已安装态：pi-token-speed 已装 → 只读「已安装」，不出一键安装按钮
    const doneCard = screen.getByText("生成速度").closest("article")!;
    expect(doneCard).toHaveClass("installed");
    expect(screen.getByText("已安装")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "一键安装 生成速度" })).toBeNull();
    // 一键安装：直接 POST /plugins/install（source=npm:<pkg>，默认全部工作区），确认卡带推荐授权提示与预勾
    fireEvent.click(screen.getByRole("button", { name: "一键安装 联网搜索" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/plugins/install", { source: "npm:pi-web-search", scope: "all" }));
    await vi.waitFor(() => expect(screen.getByText("已安装并登记到全部工作区（新会话生效）。")).toBeInTheDocument());
    expect(screen.getByText(/精选推荐授权：developer、common-develop（已预勾可用角色）/)).toBeInTheDocument();
    expect(screen.getByText("web_search")).toBeInTheDocument(); // 确认卡工具清单
    // 授权提交：common-develop 不在角色清单 → 只预勾 developer
    fireEvent.click(screen.getByRole("button", { name: /按勾选授权并完成/ }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/plugins/authorize", { name: "pi-web-search", roles: ["developer"] }));
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("授权完成"), "info");
  });
});
