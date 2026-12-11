// roles-panel.test.tsx — 角色面板 Wa 对齐结构断言：
// ① 页头 .set-head（标题+hint，主操作「＋ 新建角色」置右 .set-head-actions）
// ② 工具边界拆为 .set-field 标签 + .set-hint，工具 chips（30+）默认折叠可展开（勾选逻辑不变）
// ③ 删除角色用 .danger-btn 显性按钮 + uiConfirm 危险确认 → /roles/delete
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { RolesPanel } from "./roles-panel";

const { apiMock, confirmMock } = vi.hoisted(() => ({ apiMock: vi.fn(), confirmMock: vi.fn() }));
vi.mock("./api", () => ({ api: apiMock }));
vi.mock("./ui", () => ({ uiConfirm: confirmMock })); // type-only 导入（ModelGroup/ToastLevel）编译期擦除

const roleCfg = { displayName: "分析师", tools: ["read", "grep"], cwd: "$repo", readOnly: false, model: "glm-5.2:high", systemPrompt: "" };

beforeEach(() => {
	apiMock.mockReset();
	apiMock.mockImplementation((path: string) => (path === "/models" ? Promise.resolve([]) : Promise.resolve({ ok: true })));
	confirmMock.mockReset();
});

describe("RolesPanel（Wa 骨架对齐）", () => {
	test("页头 set-head：主操作置右；工具边界拆 set-field + set-hint；chips 默认折叠可展开", () => {
		const { container } = render(<RolesPanel roles={{ analyst: roleCfg }} onError={vi.fn()} onRefresh={vi.fn()} />);
		const head = container.querySelector(".set-head");
		expect(head?.querySelector("strong")).toHaveTextContent("角色");
		expect(head?.querySelector(".set-hint")).toBeInTheDocument();
		expect(head?.querySelector(".set-head-actions button.primary")).toHaveTextContent("＋ 新建角色");

		fireEvent.click(screen.getByRole("button", { name: "＋ 新建角色" }));
		const field = container.querySelector(".role-form .set-field");
		expect(field?.querySelector(":scope > span")).toHaveTextContent("工具边界");
		expect(screen.getByText("点选启停；再点一次 = 每次调用前需确认")).toBeInTheDocument();

		// 默认折叠：只显示「已选 N 个 · 展开」，不渲染 chips；展开后 chips 在场
		const expander = screen.getByRole("button", { name: "已选 4 个 · 展开" });
		expect(expander).toHaveAttribute("aria-expanded", "false");
		expect(container.querySelector(".tool-chips")).toBeNull();
		fireEvent.click(expander);
		expect(expander).toHaveAttribute("aria-expanded", "true");
		expect(container.querySelector(".tool-chips")).not.toBeNull();
		expect(screen.getByText("bash")).toBeInTheDocument();
	});

	test("保存按钮为「保存」+ title 说明；删除角色走 .danger-btn + uiConfirm(danger) → /roles/delete", async () => {
		confirmMock.mockResolvedValue(true);
		const onRefresh = vi.fn();
		const { container } = render(<RolesPanel roles={{ analyst: roleCfg }} onError={vi.fn()} onRefresh={onRefresh} />);
		fireEvent.change(screen.getByLabelText("选择角色"), { target: { value: "analyst" } });

		expect(screen.getByRole("button", { name: "保存" })).toHaveAttribute("title", expect.stringContaining("热生效"));

		const delBtn = screen.getByRole("button", { name: "删除角色" });
		expect(delBtn).toHaveClass("danger-btn");
		expect(container.querySelector(".create-bar")).toBeNull(); // 旧 create-bar 已改 set-toolbar
		fireEvent.click(delBtn);
		await waitFor(() => expect(confirmMock).toHaveBeenCalledWith(expect.stringContaining("analyst"), { danger: true }));
		await waitFor(() => expect(apiMock).toHaveBeenCalledWith("/roles/delete", { name: "analyst" }));
		expect(onRefresh).toHaveBeenCalled();
	});
});
