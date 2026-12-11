// skills.test.tsx — 技能分区页结构对齐（设置中心分区页公共样式）：
// ① .set-head（标题「技能」+ .set-hint，实现细节进 title） ② 路径不再常驻（收进条目 title） ③ 空状态 .set-empty
// ④ 删除流程：.danger-btn → uiConfirm({danger:true}) 文案含「移到回收目录可恢复」→ DELETE /skills {path} → 刷新；取消不发请求；失败 toast
// 网络层桩：mock ../api 按 path/method 分发（全部 resolve，拒绝路径不做未处理拒绝）。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { SkillsPanel } from "./skills";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args), base: "/api" }));

const uiConfirmMock = vi.fn();
vi.mock("../ui", () => ({ uiConfirm: (...a: unknown[]) => uiConfirmMock(...a), uiPrompt: vi.fn(), uiPick: vi.fn() }));

const skills = [
  { name: "react-setup", description: "前端组件脚手架", enabled: true, path: "_shared/skills/react-setup", source: "shared", shadowed: false },
  { name: "react-setup", description: "用户级同名技能（被遮蔽）", enabled: false, path: "~/.pi/skills/react-setup", source: "user", shadowed: true },
];

const listOnly = () => apiMock.mockImplementation((path: string) => (path === "/skills" ? Promise.resolve(skills) : Promise.resolve({})));

beforeEach(() => {
  apiMock.mockReset();
  listOnly();
  uiConfirmMock.mockReset().mockResolvedValue(false);
});

describe("SkillsPanel：分区页结构", () => {
  test(".set-head（标题「技能」+ hint）；notice 缩为一句、优先级细节进 title", async () => {
    render(<SkillsPanel onError={vi.fn()} />);
    await screen.findByText("前端组件脚手架");
    expect(document.querySelector(".set-head>strong")).toHaveTextContent("技能");
    const hint = document.querySelector(".set-head .set-hint") as HTMLElement;
    expect(hint).not.toBeNull();
    expect(hint.getAttribute("title")).toContain("专属"); // 来源优先级细节进 title
    expect(document.querySelector(".notice p")).toHaveTextContent("同名技能按来源优先级取一生效");
    expect(document.querySelector(".notice p")?.getAttribute("title")).toContain("MR 评审");
  });

  test("路径不再常驻（收进条目 title）；空列表渲染 .set-empty 空状态卡", async () => {
    const r = render(<SkillsPanel onError={vi.fn()} />);
    await screen.findByText("前端组件脚手架");
    expect(document.querySelector(".skill-path")).toBeNull(); // 常驻 code 已收起
    expect(screen.getByTitle("_shared/skills/react-setup")).toBeInTheDocument(); // 路径在条目名 title
    r.unmount();
    apiMock.mockImplementation((path: string) => (path === "/skills" ? Promise.resolve([]) : Promise.resolve({})));
    render(<SkillsPanel onError={vi.fn()} />);
    await vi.waitFor(() => expect(document.querySelector(".set-empty")).not.toBeNull());
    expect(document.querySelector(".set-empty>i")).not.toBeNull();
    expect(document.querySelector(".set-empty>strong")).toHaveTextContent("还没有技能");
    expect(document.querySelector(".set-empty>p")).not.toBeNull();
  });
});

describe("SkillsPanel：删除流程（移到回收目录，可恢复）", () => {
  test("每行 .danger-btn 删除入口；被遮蔽条目同样可删", async () => {
    const { container } = render(<SkillsPanel onError={vi.fn()} />);
    await screen.findByText("前端组件脚手架");
    const btns = container.querySelectorAll("article .row-actions .danger-btn");
    expect(btns.length).toBe(2); // 遮蔽行也有删除入口（toggle 置灰不影响删除）
    expect(btns[0]).toHaveTextContent("删除");
    expect(btns[0].getAttribute("title")).toContain("回收目录");
  });

  test("点击 → uiConfirm({danger:true}) 文案含移到回收目录/可恢复；取消不发 DELETE", async () => {
    const { container } = render(<SkillsPanel onError={vi.fn()} />);
    await screen.findByText("前端组件脚手架");
    fireEvent.click(container.querySelectorAll("article .row-actions .danger-btn")[0]);
    await vi.waitFor(() => expect(uiConfirmMock).toHaveBeenCalledTimes(1));
    const msg = String(uiConfirmMock.mock.calls[0][0]);
    expect(msg).toContain("react-setup");
    expect(msg).toContain("回收目录");
    expect(msg).toContain("可恢复");
    expect(uiConfirmMock.mock.calls[0][1]).toEqual({ danger: true });
    expect(apiMock).not.toHaveBeenCalledWith("/skills", expect.anything(), { method: "DELETE" }); // 默认取消：不发请求
  });

  test("确认 → DELETE /skills 带 {path}（遮蔽条目按 path 不按名字）→ 成功刷新列表，条目消失", async () => {
    uiConfirmMock.mockResolvedValue(true);
    const after = [skills[0]]; // 删除被遮蔽的 user 行 → 刷新后只剩 shared 行
    let deleted = false;
    apiMock.mockImplementation((path: string, body?: unknown, opts?: { method?: string }) => {
      if (path === "/skills" && opts?.method === "DELETE") { deleted = true; return Promise.resolve({ ok: true }); }
      return Promise.resolve(deleted ? after : skills); // GET：删除前全量，删除后（refresh）返回已少了的列表
    });
    const { container } = render(<SkillsPanel onError={vi.fn()} />);
    await screen.findByText("前端组件脚手架");
    fireEvent.click(container.querySelectorAll("article .row-actions .danger-btn")[1]); // 遮蔽行
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/skills", { path: "~/.pi/skills/react-setup" }, { method: "DELETE" }));
    await vi.waitFor(() => expect(screen.queryByText("用户级同名技能（被遮蔽）")).not.toBeInTheDocument()); // 刷新后消失
    expect(container.querySelectorAll("article").length).toBe(1);
  });

  test("失败 → onError toast（含技能名与错误），不出成功提示", async () => {
    uiConfirmMock.mockResolvedValue(true);
    const onErr = vi.fn();
    apiMock.mockImplementation((path: string, body?: unknown, opts?: { method?: string }) =>
      path === "/skills" && opts?.method === "DELETE" ? Promise.reject(new Error("目录被占用")) : Promise.resolve(body === undefined ? skills : skills));
    const { container } = render(<SkillsPanel onError={onErr} />);
    await screen.findByText("前端组件脚手架");
    fireEvent.click(container.querySelectorAll("article .row-actions .danger-btn")[0]);
    await vi.waitFor(() => expect(onErr).toHaveBeenCalledWith("react-setup 删除失败：目录被占用"));
  });
});
