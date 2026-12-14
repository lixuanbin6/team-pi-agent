// agents.test.tsx — PLAN-AGENTS-WS 阶段 2「智能体工作区」UI（AgentsWsPanel）。
// ① 列表渲染（[当前]/缺配置 pill + scripts/prompts/skills 计数 + 大小 + [文件][备份(置灰)][删除]）
// ② 创建流：非法名正则拦截（错误提示 + 创建键禁用 + 不发请求）→ 合法名 + 技能多选载荷
// ③ 删除确认流：uiConfirm 取消不发请求；确认 → DELETE {name, confirm:true}（不带 force）
// ④ 删除 409：Modal 列流式会话 + 逐字输入工作区名才解锁 → force:true
// ⑤ FileBrowserModal：binary 置灰、tab 切换、编辑保存带 hash、保存 409 → 冲突面板（current/diff + 重新加载）
//    新建扩展名前端预校验（白名单外拦截不发请求，白名单内新建不带 hash）。
// 网络层桩：mock ../api 按 path 分发（对齐 mcp.test.tsx 模式）。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { AgentsWsPanel } from "./agents";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args), base: "/api" }));
// 危险操作确认桩：默认 false（拦截删除），用例内翻 true
const uiConfirmMock = vi.fn();
vi.mock("../ui", () => ({ uiConfirm: (...a: unknown[]) => uiConfirmMock(...a) }));

const wsDemo = {
  name: "demo-agent", hasConfig: true, description: "示例智能体",
  mcpCount: 1, skillsCount: 2, scriptsCount: 2, promptsCount: 1, totalBytes: 4096, mtime: "2026-12-11T10:00:00Z",
};
const wsBare = {
  name: "sandbox", hasConfig: false, mcpCount: 0, skillsCount: 0, scriptsCount: 0, promptsCount: 0, totalBytes: 0, mtime: "2026-12-11T09:00:00Z",
};
const wsList = () => ({ current: "demo-agent", list: [wsDemo, wsBare] });
const err409 = (body: unknown) => Object.assign(new Error("conflict"), { status: 409, body });

beforeEach(() => {
  apiMock.mockReset();
  uiConfirmMock.mockReset().mockResolvedValue(false);
  apiMock.mockImplementation((path: string) => {
    if (path === "/agents/workspaces") return Promise.resolve(wsList());
    if (path === "/skills") return Promise.resolve([
      { name: "code-review", description: "代码评审", source: "shared" },
      { name: "my-notes", description: "笔记", source: "user" },
      { name: "proj-only", source: "project" }, // 非 shared/user：创建 Modal 不列
      { name: "agent-only", source: "agent" },
    ]);
    return Promise.resolve({ ok: true });
  });
});

describe("AgentsWsPanel（智能体工作区）", () => {
  test("列表渲染：[当前]/缺配置 pill、计数 pills、大小、文件/备份(置灰)/删除按钮", async () => {
    render(<AgentsWsPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(screen.getByText("demo-agent")).toBeInTheDocument());
    expect(screen.getByText("当前", { selector: ".pill.ok" })).toBeInTheDocument();
    expect(screen.getByText("缺配置", { selector: ".pill.warn" })).toBeInTheDocument();
    expect(screen.getByText("scripts 2")).toBeInTheDocument();
    expect(screen.getByText("prompts 1")).toBeInTheDocument();
    expect(screen.getByText("skills 2")).toBeInTheDocument();
    expect(screen.getByText("4.0 KB")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "demo-agent 文件" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "demo-agent 备份" })).toBeDisabled(); // 阶段 3 上线前置灰
    expect(screen.getByRole("button", { name: "demo-agent 删除" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "sandbox 删除" })).toBeInTheDocument();
  });

  test("创建流：非法名正则拦截（提示+禁用+不发请求）→ 合法名带技能多选发出 create", async () => {
    render(<AgentsWsPanel onError={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "+ 新建工作区" }));
    const input = screen.getByLabelText("工作区名称");
    fireEvent.change(input, { target: { value: "bad name!" } });
    expect(screen.getByRole("alert")).toHaveTextContent("只能含字母数字");
    expect(screen.getByRole("button", { name: "创建" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    expect(apiMock.mock.calls.some(([p]) => p === "/agents/workspaces/create")).toBe(false);
    // 技能多选只列 shared/user 源（project/agent 不进候选；/skills 异步返回，用 findBy 等待）
    expect(await screen.findByRole("checkbox", { name: "code-review" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "my-notes" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "proj-only" })).not.toBeInTheDocument();
    // 合法名 + 勾选共享技能 → create 载荷
    fireEvent.change(input, { target: { value: "demo-2" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "code-review" }));
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/agents/workspaces/create", { name: "demo-2", skills: ["code-review"] }));
    // 成功后进入「切换过去/完成」态（创建不自动切换）
    expect(await screen.findByRole("button", { name: "切换过去" })).toBeInTheDocument();
  });

  test("删除确认流：取消不发请求；确认后 DELETE 带 confirm 不带 force，成功 toast 并刷新", async () => {
    const onError = vi.fn();
    render(<AgentsWsPanel onError={onError} />);
    await vi.waitFor(() => expect(screen.getByText("demo-agent")).toBeInTheDocument());
    // 取消（uiConfirm 默认 false）：不发删除请求
    fireEvent.click(screen.getByRole("button", { name: "demo-agent 删除" }));
    expect(apiMock).not.toHaveBeenCalledWith("/agents/workspaces", { name: "demo-agent", confirm: true }, { method: "DELETE" });
    // 确认 → DELETE（不带 force）→ 成功 toast
    uiConfirmMock.mockResolvedValue(true);
    fireEvent.click(screen.getByRole("button", { name: "demo-agent 删除" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/agents/workspaces", { name: "demo-agent", confirm: true }, { method: "DELETE" }));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining("已移入回收目录"), "info"));
  });

  test("删除 409：Modal 列流式会话 + 输入工作区名逐字确认才解锁 → force:true", async () => {
    uiConfirmMock.mockResolvedValue(true);
    apiMock.mockImplementation((path: string, body?: unknown, opts?: { method?: string }) => {
      const method = opts?.method ?? (body !== undefined ? "POST" : "GET");
      if (path === "/agents/workspaces" && method === "DELETE") {
        const b = body as { name: string; force?: boolean };
        if (!b?.force) return Promise.reject(err409({ error: "流式会话", busy: ["t1:coder", "t2:reviewer"] }));
        return Promise.resolve({ ok: true, trash: "/trash/demo-agent" });
      }
      if (path === "/agents/workspaces") return Promise.resolve(wsList());
      return Promise.resolve({ ok: true });
    });
    render(<AgentsWsPanel onError={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "demo-agent 删除" }));
    const modal = await screen.findByRole("dialog", { name: "强制删除 demo-agent" });
    expect(modal.textContent).toContain("t1:coder");
    expect(modal.textContent).toContain("t2:reviewer");
    const goBtn = screen.getByRole("button", { name: "强制删除" });
    expect(goBtn).toBeDisabled();
    fireEvent.change(screen.getByLabelText("输入工作区名以确认"), { target: { value: "demo" } });
    expect(goBtn).toBeDisabled(); // 非逐字匹配不解锁
    fireEvent.change(screen.getByLabelText("输入工作区名以确认"), { target: { value: "demo-agent" } });
    fireEvent.click(goBtn);
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/agents/workspaces", { name: "demo-agent", confirm: true, force: true }, { method: "DELETE" }));
  });

  test("FileBrowserModal：binary 置灰 / tab 切换 / 保存带 hash / 409 冲突展示 current+diff 与重新加载 / 扩展名预校验", async () => {
    let putFails = true; // 首次保存 409，重载后翻回成功
    let reads = 0;
    apiMock.mockImplementation((path: string, body?: unknown, opts?: { method?: string }) => {
      const method = opts?.method ?? (body !== undefined ? "POST" : "GET");
      if (path.startsWith("/agents/files?")) {
        const dir = new URLSearchParams(String(path).split("?")[1]).get("dir");
        if (dir === "prompts") return Promise.resolve({ ws: "demo-agent", dir, files: [{ name: "report.md", size: 100, mtimeMs: 1, binary: false }] });
        return Promise.resolve({ ws: "demo-agent", dir, files: [
          { name: "watch.sh", size: 210, mtimeMs: 1, binary: false },
          { name: "logo.png", size: 2048, mtimeMs: 1, binary: true },
        ] });
      }
      if (path.startsWith("/agents/files/read?")) { reads++; return Promise.resolve({ path: "watch.sh", content: "line1\nline2", hash: "h1", truncated: false, total: 11 }); }
      if (path === "/agents/files" && method === "PUT") {
        if (putFails) return Promise.reject(err409({ error: "已被其他修改更新", currentHash: "srv", current: "server text\n", diff: { added: 2, removed: 1 } }));
        return Promise.resolve({ ok: true, hash: "h2", created: false });
      }
      if (path === "/agents/workspaces") return Promise.resolve(wsList());
      return Promise.resolve({ ok: true });
    });
    render(<AgentsWsPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(screen.getByText("demo-agent")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "demo-agent 文件" }));
    const modal = await screen.findByRole("dialog", { name: "文件管理 demo-agent" });
    await vi.waitFor(() => expect(screen.getByText("watch.sh")).toBeInTheDocument());
    // binary 置灰：行有 is-binary，编辑禁用
    const rows = Array.from(modal.querySelectorAll(".ws-file-row"));
    const binaryRow = rows.find((r) => r.textContent!.includes("logo.png"))!;
    expect(binaryRow).toHaveClass("is-binary");
    expect(binaryRow.querySelector("button")!).toBeDisabled();
    // tab 切换到 prompts
    fireEvent.click(screen.getByRole("tab", { name: "prompts" }));
    await vi.waitFor(() => expect(screen.getByText("report.md")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("tab", { name: "scripts" }));
    await vi.waitFor(() => expect(screen.getByText("watch.sh")).toBeInTheDocument());
    // 编辑：读回内容 + 保存带读取时 hash
    const watchRow = Array.from(modal.querySelectorAll(".ws-file-row")).find((r) => r.textContent!.includes("watch.sh"))!;
    fireEvent.click(watchRow.querySelector("button")!);
    const editor = await screen.findByLabelText("文件内容");
    expect(editor).toHaveValue("line1\nline2");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/agents/files", { ws: "demo-agent", dir: "scripts", path: "watch.sh", content: "line1\nline2", hash: "h1" }, { method: "PUT" }));
    // 409 冲突：展示 current + diff 概要 + 重新加载入口（不关闭编辑器、不覆盖）
    expect(await screen.findByRole("alert")).toHaveTextContent("保存冲突");
    expect(screen.getByText(/新增 2 行 \/ 删除 1 行/)).toBeInTheDocument();
    expect(screen.getByLabelText("服务端当前内容")).toHaveTextContent("server text");
    putFails = false;
    fireEvent.click(screen.getByRole("button", { name: "重新加载服务端内容" }));
    await vi.waitFor(() => expect(reads).toBe(2)); // 重新拉取服务端现文
    await vi.waitFor(() => expect(screen.queryByRole("alert")).toBeNull()); // 冲突面板清掉
    // 返回列表 → 新建扩展名预校验：白名单外拦截不发请求
    fireEvent.click(screen.getByRole("button", { name: "返回列表" }));
    const nf = screen.getByLabelText("新建文件名");
    fireEvent.change(nf, { target: { value: "evil.exe" } });
    expect(screen.getByRole("alert")).toHaveTextContent("扩展名须在白名单内");
    expect(screen.getByRole("button", { name: "新建" })).toBeDisabled();
    // 白名单内：新建不带 hash（后端对已存在目标 400 拒绝，绝不静默覆盖）
    fireEvent.change(nf, { target: { value: "notes.md" } });
    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/agents/files", { ws: "demo-agent", dir: "scripts", path: "notes.md", content: "" }, { method: "PUT" }));
  });
});
