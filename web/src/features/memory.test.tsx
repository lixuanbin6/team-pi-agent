// memory.test.tsx — F3 记忆 UI：① scope 变更确认（影响面文案/取消不改/确认才写） ② 手动添加的抽取阶段态
// （排队→抽取中→完成 / 失败，SSE reqId 隔离多端）。网络层桩：mock ../api + stub 全局 fetch。
// ③ 记忆行展开态结构（mem 修饰）：chevron/aria-expanded、元信息「标签 值」成对按序、缺省字段不显示、
//   id 复制不打断展开、删除钮 .danger-btn 两段确认、Enter 键盘展开。
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { MemoryPanel } from "./memory";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args), base: "/api", authHeaders: () => ({}) }));

const uiConfirmMock = vi.fn();
vi.mock("../ui", () => ({ uiConfirm: (...a: unknown[]) => uiConfirmMock(...a), uiPrompt: vi.fn(), uiPick: vi.fn() }));

let sseHandlers: ((d: any) => void)[] = [];
vi.mock("../lib/sse", () => ({ onSSE: (h: any) => { sseHandlers.push(h); return () => {}; } }));

const cfg = { url: "http://127.0.0.1:8050", enabled: true, scope: "proj-a", resolvedScope: "proj-a", active: true, healthy: true };

let fetchMock: ReturnType<typeof vi.fn>;
let resolveAdd!: (v: Response) => void;
let lastAddBody: any;
const projectPuts: any[] = [];

beforeEach(() => {
  sseHandlers = []; projectPuts.length = 0; lastAddBody = undefined;
  uiConfirmMock.mockReset().mockResolvedValue(false);
  apiMock.mockReset();
  apiMock.mockImplementation((path: string) => {
    if (path === "/memory/config") return Promise.resolve(cfg);
    if (path.startsWith("/memory/list")) return Promise.resolve({ items: [], page: 1, pageSize: 50, total: 0, hasMore: false });
    if (path === "/memory/search") return Promise.resolve({ hits: [] });
    return Promise.resolve({});
  });
  fetchMock = vi.fn((url: any, init?: any) => {
    const u = String(url);
    if (u.includes("/memory/add")) { lastAddBody = JSON.parse(init.body); return new Promise((res) => { resolveAdd = res; }); }
    if (u.includes("/memory/project")) { projectPuts.push(JSON.parse(init.body)); return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 })); }
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const openDrawer = async () => {
  render(<MemoryPanel onError={vi.fn()} />);
  await screen.findByLabelText("语义搜索记忆");
  fireEvent.click(screen.getByLabelText("记忆设置"));
  return screen.getByLabelText(/作用域/) as HTMLInputElement;
};

const emitAdd = (frame: Record<string, unknown>) => act(() => { for (const h of sseHandlers) h({ type: "memory-add", ...frame }); });

describe("MemoryPanel：scope 变更确认", () => {
  test("改 scope 失焦 → 弹确认（文案含影响面）；确认 → 才写新值", async () => {
    uiConfirmMock.mockResolvedValue(true);
    const input = await openDrawer();
    fireEvent.change(input, { target: { value: "global" } });
    fireEvent.blur(input);
    await vi.waitFor(() => expect(uiConfirmMock).toHaveBeenCalledTimes(1));
    const msg = String(uiConfirmMock.mock.calls[0][0]);
    expect(msg).toContain("影响面");
    expect(msg).toContain("proj-a");
    expect(msg).toContain("global");
    expect(msg).toContain("不会迁移");
    await vi.waitFor(() => expect(projectPuts).toEqual([{ enabled: true, scope: "global" }]));
  });

  test("取消确认 → 不发请求，输入回显原值", async () => {
    uiConfirmMock.mockResolvedValue(false);
    const input = await openDrawer();
    fireEvent.change(input, { target: { value: "global" } });
    fireEvent.blur(input);
    await vi.waitFor(() => expect(uiConfirmMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect((screen.getByLabelText(/作用域/) as HTMLInputElement).value).toBe("proj-a"));
    expect(projectPuts).toEqual([]);
  });

  test("scope 未变失焦 → 不弹确认", async () => {
    const input = await openDrawer();
    fireEvent.blur(input);
    expect(uiConfirmMock).not.toHaveBeenCalled();
    expect(projectPuts).toEqual([]);
  });
});

describe("MemoryPanel：手动添加的抽取阶段态", () => {
  const add = async () => {
    render(<MemoryPanel onError={vi.fn()} />);
    const input = await screen.findByLabelText("手动添加记忆");
    fireEvent.change(input, { target: { value: "记住：交付前跑 verify" } });
    fireEvent.click(screen.getByText("添加"));
  };

  test("点击后排队 → SSE 抽取中 → 完成（reqId 隔离：别人的帧不接管）", async () => {
    await add();
    expect(lastAddBody.reqId).toBeTruthy();
    expect(screen.getByText("排队中…")).toBeInTheDocument();
    // 别人那单（reqId 不匹配）→ 不接管本地按钮
    emitAdd({ stage: "extracting", reqId: "someone-else" });
    expect(screen.getByText("排队中…")).toBeInTheDocument();
    // 自己的抽取帧
    emitAdd({ stage: "extracting", reqId: lastAddBody.reqId });
    expect(screen.getByText("抽取中…")).toBeInTheDocument();
    // 完成帧（经 SSE，先于 HTTP 响应到达也立即呈现）
    emitAdd({ stage: "done", reqId: lastAddBody.reqId });
    await vi.waitFor(() => expect(screen.getByText("已完成")).toBeInTheDocument());
    resolveAdd(new Response(JSON.stringify({ ok: true, stage: "done" }), { status: 200 }));
    await vi.waitFor(() => expect(screen.getByText("已完成")).toBeInTheDocument()); // 终态保持（闭包反馈），直到下一次添加重置
    await vi.waitFor(() => expect((screen.getByLabelText("手动添加记忆") as HTMLInputElement).value).toBe("")); // 响应落定后草稿已清
  });

  test("写入失败 → 失败态可见（含错误摘要），响应失败不覆盖为成功", async () => {
    await add();
    emitAdd({ stage: "failed", reqId: lastAddBody.reqId, reason: "mem0 502" });
    expect(screen.getByText("写入失败")).toBeInTheDocument();
    expect(screen.getByText("✕ mem0 502")).toBeInTheDocument();
    resolveAdd(new Response(JSON.stringify({ error: "写入失败：mem0 502" }), { status: 502 }));
    await vi.waitFor(() => expect(screen.getByText("写入失败")).toBeInTheDocument()); // 失败态不被响应覆盖
  });
});

describe("MemoryPanel：设置中心分区页结构对齐", () => {
  test("页头 .set-head；空列表走 .set-empty 卡；抽屉字段中文化且技术名进 title", async () => {
    const { container } = render(<MemoryPanel onError={vi.fn()} />);
    expect(container.querySelector(".set-head>strong")).toHaveTextContent("记忆");
    const empty = await screen.findByText("还没有记忆");
    expect(empty.closest(".set-empty")).not.toBeNull();
    expect(container.querySelector(".set-empty>p")).toHaveTextContent("手动添加");
    fireEvent.click(screen.getByLabelText("记忆设置"));
    expect((screen.getByLabelText(/服务地址/) as HTMLInputElement).closest(".set-field")).not.toBeNull();
    expect(screen.getByText("失焦自动保存").getAttribute("title")).toContain("mem0");
    expect(screen.getByText("按项目隔离").getAttribute("title")).toContain("scope");
  });
});

describe("MemoryPanel：记忆行展开态结构（mem 修饰）", () => {
  const withItems = (items: unknown[]) => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/memory/config") return Promise.resolve(cfg);
      if (path.startsWith("/memory/list")) return Promise.resolve({ items, page: 1, pageSize: 50, total: items.length, hasMore: false });
      if (path === "/memory/search") return Promise.resolve({ hits: [] });
      return Promise.resolve({});
    });
  };

  test("展开后：chevron+aria-expanded 就位，元信息按「来源/功能/工单/写入时间/作用域」成对渲染，id 截断元素带完整 title", async () => {
    withItems([{ id: "mem-full-1", memory: "【SQL|分页】Oracle 分页用 ROWNUM 包一层再取页", ticket: "HLKCRM-1234", attributedTo: "assistant", createdAt: "2025-06-01T10:30:00+08:00", kind: "convention" }]);
    render(<MemoryPanel onError={vi.fn()} />);
    const txt = await screen.findByText("Oracle 分页用 ROWNUM 包一层再取页");
    const row = txt.closest('[role="button"]')!;
    expect(row).toHaveClass("frow", "mem");
    expect(row).not.toHaveClass("open");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(row.querySelector(".mem-chev")).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(txt);
    expect(row).toHaveClass("open");
    expect(row.getAttribute("aria-expanded")).toBe("true");
    const meta = row.querySelector(".mem-meta")!;
    expect(meta.classList.contains("meta")).toBe(false); // 不再沿用公共 .frow .meta 抢宽版式
    const pairs = [...meta.querySelectorAll(".mem-pair")];
    expect(pairs.map((p) => p.querySelector("em")!.textContent)).toEqual(["来源", "功能", "工单", "写入时间", "作用域"]);
    expect(pairs[0].textContent).toContain("助手沉淀");
    expect(pairs[1].textContent).toContain("分页");
    expect(pairs[2].textContent).toContain("HLKCRM-1234");
    expect(pairs[3].textContent).toContain(new Date("2025-06-01T10:30:00+08:00").toLocaleString());
    expect(pairs[4].textContent).toContain("proj-a");
    const idBtn = meta.querySelector(".mem-id")!;
    expect(idBtn.textContent).toBe("mem-full-1");
    expect(idBtn.getAttribute("title")).toContain("mem-full-1");
  });

  test("无功能/工单/写入时间的记忆不渲染对应字段；点 id 复制完整 id 且不打断展开", async () => {
    withItems([{ id: "mem-bare-2", memory: "纯文本记忆：不带分类前缀", attributedTo: "user" }]);
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<MemoryPanel onError={vi.fn()} />);
    const txt = await screen.findByText("纯文本记忆：不带分类前缀");
    const row = txt.closest('[role="button"]')!;
    fireEvent.click(txt);
    const meta = row.querySelector(".mem-meta")!;
    expect([...meta.querySelectorAll(".mem-pair em")].map((e) => e.textContent)).toEqual(["来源", "作用域"]); // 缺省字段不显示
    expect(meta.textContent).not.toContain("工单");
    expect(meta.textContent).not.toContain("写入时间");
    expect(meta.textContent).toContain("用户/手动");
    fireEvent.click(meta.querySelector(".mem-id")!);
    expect(writeText).toHaveBeenCalledWith("mem-bare-2");
    expect(row.getAttribute("aria-expanded")).toBe("true");
  });

  test("删除钮为 .del.danger-btn 且保留两段确认；Enter 键盘可展开行", async () => {
    withItems([{ id: "mem-del-3", memory: "记住：交付前跑 verify" }]);
    render(<MemoryPanel onError={vi.fn()} />);
    const txt = await screen.findByText("记住：交付前跑 verify");
    const row = txt.closest('[role="button"]')!;
    fireEvent.keyDown(row, { key: "Enter" });
    expect(row.getAttribute("aria-expanded")).toBe("true");
    const del = row.querySelector("button.del")!;
    expect(del).toHaveClass("danger-btn");
    expect(del.textContent).toBe("删除");
    fireEvent.click(del);
    expect(del.textContent).toBe("确认删除"); // 第一次：只 arm 不发请求
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(fetchMock.mock.calls.some(([u]: any) => String(u).includes("/memory/item"))).toBe(false);
    fireEvent.click(del);
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([u, i]: any) => String(u).includes("/memory/item") && i?.method === "DELETE")).toBe(true));
    await vi.waitFor(() => expect(screen.queryByText("记住：交付前跑 verify")).toBeNull()); // 删除后行移除
  });
});

describe("MemoryPanel：召回计数小标（§1 重要性评分列表透出）", () => {
  test("hits>0 显示「召回 N 次」，无召回不显示", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/memory/config") return Promise.resolve(cfg);
      if (path.startsWith("/memory/list")) return Promise.resolve({ items: [
        { id: "mem-rec-1", memory: "【SQL|分页】Oracle 分页用 FETCH NEXT", kind: "convention", hits: 3 },
        { id: "mem-rec-2", memory: "【SQL|索引】查询带 WHERE 才走索引", kind: "convention", hits: 0 },
      ], page: 1, pageSize: 50, total: 2, hasMore: false });
      return Promise.resolve({});
    });
    render(<MemoryPanel onError={vi.fn()} />);
    const badge = await screen.findByText("召回 3 次");
    expect(badge).toHaveClass("mem-hits");
    expect(badge.closest('[role="button"]')).toContainElement(screen.getByText("Oracle 分页用 FETCH NEXT"));
    expect(screen.queryByText("召回 0 次")).toBeNull(); // 无召回不显示
  });
});
