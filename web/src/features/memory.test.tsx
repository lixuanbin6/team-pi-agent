// memory.test.tsx — F3 记忆 UI：① scope 变更确认（影响面文案/取消不改/确认才写） ② 手动添加的抽取阶段态
// （排队→抽取中→完成 / 失败，SSE reqId 隔离多端）。网络层桩：mock ../api + stub 全局 fetch。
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
