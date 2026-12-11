// skills.test.tsx — 技能分区页结构对齐（设置中心分区页公共样式）：
// ① .set-head（标题「技能」+ .set-hint，实现细节进 title） ② 路径不再常驻（收进条目 title） ③ 空状态 .set-empty
// 网络层桩：mock ../api 按 path 分发（全部 resolve，拒绝路径不做未处理拒绝）。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { SkillsPanel } from "./skills";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args), base: "/api" }));

const skills = [
  { name: "react-setup", description: "前端组件脚手架", enabled: true, path: "_shared/skills/react-setup", source: "shared", shadowed: false },
  { name: "react-setup", description: "用户级同名技能（被遮蔽）", enabled: false, path: "~/.pi/skills/react-setup", source: "user", shadowed: true },
];

beforeEach(() => {
  apiMock.mockReset();
  apiMock.mockImplementation((path: string) => (path === "/skills" ? Promise.resolve(skills) : Promise.resolve({})));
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
