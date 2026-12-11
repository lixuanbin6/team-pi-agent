// knowledge.test.tsx — F3 知识库增强前端组件测试：
// ① 编辑流程（编辑索引 → textarea 全文编辑 → 保存载荷带内容+指纹 → 成功关弹层刷列表）
// ② 冲突提示（409 → 告警条 + 差异概要，不覆盖编辑内容；重新加载拉回磁盘现文）
// ③ docs/ 导入（候选列出、已收录禁选标注、按追加入口同款格式追加到所选小节）
// ④ 预览截断提示（truncated → 「已截断，共 N 字」；不截断不显示）
// 网络层桩：mock ../api 按 path/method 分发（api 的 409 body 附带行为在 api.test.tsx 单测）。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { KnowledgePanel, appendEntries } from "./knowledge";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args) }));

const RAW = "### 有文档的功能\n- 旧条目 → docs/old/（旧的）\n";
const SCAN = [
  { title: "设计文档", path: "docs/v39/设计.md", summary: "积分范围设计", exists: false },
  { title: "历史归档", path: "docs/old-hist.md", summary: "历史记录", exists: true },
];

let diskRaw = RAW; // 模拟磁盘现文（GET /knowledge/index 返回它）
let putCalls: { path: string; body: any; method: string }[] = [];
let putImpl: () => Promise<unknown> = () => Promise.resolve({ ok: true, hash: "hash-next" });

beforeEach(() => {
  diskRaw = RAW;
  putCalls = [];
  putImpl = () => Promise.resolve({ ok: true, hash: "hash-next" });
  apiMock.mockReset();
  apiMock.mockImplementation((path: string, body?: unknown, opts?: { method?: string }) => {
    const method = opts?.method ?? (body !== undefined ? "POST" : "GET");
    if (path === "/knowledge/index") {
      if (method === "PUT") {
        putCalls.push({ path, body, method });
        // 成功才落盘（模拟服务端持久化）；409 冲突不动磁盘
        return putImpl().then(() => { diskRaw = (body as any).content; return { ok: true, hash: "hash-next" }; });
      }
      return Promise.resolve({ scope: "demo", raw: diskRaw, hash: diskRaw === RAW ? "hash-1" : "hash-disk" });
    }
    if (path === "/knowledge/docs-scan") return Promise.resolve({ docs: SCAN });
    if (path.startsWith("/knowledge/files?")) return Promise.resolve({ files: ["a.md"] });
    if (path.startsWith("/knowledge/file?")) return Promise.resolve({ content: "# 预览标题\n\n正文", total: 12345, truncated: truncatedNext });
    return Promise.resolve({});
  });
});

let truncatedNext = true;
beforeEach(() => { truncatedNext = true; });

describe("appendEntries（导入落节，纯函数）", () => {
  test("小节已存在 → 插到该节条目块末尾（防错节），收掉节尾空行", () => {
    expect(appendEntries("### 有文档的功能\n- a → p1/（m1）\n\n### 其他\n- b → p2/（m2）\n", "有文档的功能", ["- c → p3/（m3）"]))
      .toBe("### 有文档的功能\n- a → p1/（m1）\n- c → p3/（m3）\n\n### 其他\n- b → p2/（m2）\n");
  });
  test("小节不存在 → 文末新开小节", () => {
    expect(appendEntries("### A\n- x → p/（m）\n", "新小节", ["- y → q/（n）"]))
      .toBe("### A\n- x → p/（m）\n\n### 新小节\n- y → q/（n）\n");
    expect(appendEntries("### A", "新小节", ["- y → q/（n）"]))
      .toBe("### A\n\n### 新小节\n- y → q/（n）\n");
  });
});

describe("KnowledgePanel（F3 编辑/导入/截断）", () => {
  test("编辑流程：textarea 全文编辑 → 保存载荷带内容+指纹 → 成功关弹层并刷新列表", async () => {
    render(<KnowledgePanel onError={vi.fn()} />);
    await screen.findByText("旧条目");
    fireEvent.click(screen.getByRole("button", { name: "编辑索引" }));
    const ta = await screen.findByLabelText("索引内容");
    expect(ta).toHaveValue(RAW);
    const userText = `${RAW}- 新条目 → docs/new/（新增）\n`;
    fireEvent.change(ta, { target: { value: userText } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await vi.waitFor(() => expect(putCalls.length).toBe(1));
    expect(putCalls[0].body).toEqual({ content: userText, hash: "hash-1" });
    expect(putCalls[0].method).toBe("PUT");
    await vi.waitFor(() => expect(screen.queryByLabelText("索引内容")).toBeNull()); // 成功后关弹层
    await screen.findByText("新条目"); // 列表刷新出保存后的内容
  });

  test("冲突提示：409 → 告警带差异概要，编辑内容不被覆盖；重新加载拉回磁盘现文", async () => {
    render(<KnowledgePanel onError={vi.fn()} />);
    await screen.findByText("旧条目");
    fireEvent.click(screen.getByRole("button", { name: "编辑索引" }));
    const ta = await screen.findByLabelText("索引内容");
    const userText = `${RAW}- 我的条目 → docs/mine/（我的）\n`;
    fireEvent.change(ta, { target: { value: userText } });
    putImpl = () => {
      const err = new Error("索引已被其他修改更新，请重新加载后再保存") as Error & { status?: number; body?: unknown };
      err.status = 409;
      err.body = { error: err.message, currentHash: "hash-disk", current: "### 有文档的功能\n- 他人条目 → docs/other/（别人加的）\n", diff: { added: 1, removed: 0 } };
      return Promise.reject(err);
    };
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("保存冲突");
    expect(alert).toHaveTextContent("+1 / -0 行"); // 差异概要可见
    expect(screen.getByLabelText("索引内容")).toHaveValue(userText); // 编辑内容原样保留，未被磁盘现文静默覆盖
    diskRaw = "### 有文档的功能\n- 他人条目 → docs/other/（别人加的）\n"; // 另一端已改盘
    fireEvent.click(screen.getByRole("button", { name: /重新加载磁盘内容/ }));
    await vi.waitFor(() => expect(screen.getByLabelText("索引内容")).toHaveValue(diskRaw)); // 重新加载后取到磁盘现文
    expect(screen.queryByRole("alert")).toBeNull(); // 冲突提示解除，可继续编辑
  });

  test("docs/ 导入：候选列出、已收录禁选并标注，勾选后按追加入口格式追加到所选小节", async () => {
    render(<KnowledgePanel onError={vi.fn()} />);
    await screen.findByText("旧条目");
    fireEvent.click(screen.getByRole("button", { name: "从 docs/ 导入" }));
    await screen.findByText("设计文档");
    expect(screen.getByText("已收录")).toBeInTheDocument(); // 重复条目标注
    expect(screen.getByLabelText("docs/old-hist.md")).toBeDisabled(); // 已收录默认不勾选且禁选
    const pick = screen.getByLabelText("docs/v39/设计.md") as HTMLInputElement;
    expect(pick.disabled).toBe(false);
    expect(screen.getByRole("button", { name: "导入所选" })).toBeDisabled(); // 未勾选时不可导入
    fireEvent.click(pick);
    expect(screen.getByRole("button", { name: "导入所选" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "导入所选" }));
    await vi.waitFor(() => expect(putCalls.length).toBe(1));
    const content = putCalls[0].body.content as string;
    expect(content).toContain("- 设计文档 → docs/v39/设计.md（积分范围设计）"); // 沿用追加入口条目格式
    expect(content).toContain("- 旧条目 → docs/old/（旧的）"); // 原有条目保留
    expect(content).not.toContain("old-hist"); // 重复条目不写入
    expect(putCalls[0].body.hash).toBe("hash-1"); // 以列表加载时的指纹做冲突检测基准
    await vi.waitFor(() => expect(screen.queryByText("从仓库 docs/ 导入文档到索引")).toBeNull()); // 成功后关弹层
    await screen.findByText("设计文档"); // 列表刷新出导入条目（弹层已关，此处是列表行）
  });

  test("预览截断提示：truncated → 「已截断，共 N 字」；未截断不显示", async () => {
    render(<KnowledgePanel onError={vi.fn()} />);
    await screen.findByText("旧条目");
    const row = screen.getByRole("button", { name: /旧条目/ });
    fireEvent.click(row); // 展开条目 → 拉文件列表
    fireEvent.click(await screen.findByRole("button", { name: "a.md" }));
    expect(await screen.findByText(/已截断，共 12345 字/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await vi.waitFor(() => expect(screen.queryByText(/已截断/)).toBeNull());
    fireEvent.click(row); // 行是 toggle：先收起
    fireEvent.click(row); // 再展开（重新拉文件列表）
    truncatedNext = false; // 后端未截断
    fireEvent.click(await screen.findByRole("button", { name: "a.md" }));
    await screen.findByText("预览标题");
    expect(screen.queryByText(/已截断/)).toBeNull();
  });
});

describe("KnowledgePanel：设置中心分区页结构对齐", () => {
  test("空索引 → .set-empty 空状态卡 + 一句引导（完整技术路径在 title）", async () => {
    diskRaw = "";
    const { container } = render(<KnowledgePanel onError={vi.fn()} />);
    const empty = await screen.findByText("还没有知识索引");
    expect(empty.closest(".set-empty")).not.toBeNull();
    expect(container.querySelector(".set-empty>p")).toHaveTextContent("从 docs/ 导入");
    expect(container.querySelector(".set-empty>p")).toHaveTextContent("knowledge/_index.md");
    expect(container.querySelector(".set-empty>p")).toHaveTextContent("建立索引后自动显示");
  });
});
