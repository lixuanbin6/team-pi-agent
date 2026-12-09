// LoginPage.test.tsx — TEAM-DEPLOY A1：登录页组件测试
// ① 空表单禁提交 ② 401 错误文案展示 ③ 成功 → login 存储被调用 + onLogin 回调
// 网络层桩：vi.mock ../api（组件内其余请求不涉及）
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { LoginPage } from "./LoginPage";
import { useAuth } from "../stores/auth";

const apiMock = vi.fn();
vi.mock("../api", () => ({
  api: (...args: unknown[]) => apiMock(...args),
  base: "/api",
}));

beforeEach(() => {
  apiMock.mockReset();
  localStorage.clear();
  useAuth.setState({ operator: "", authRequired: false });
});

describe("LoginPage（A1 token 登录）", () => {
  test("空字段禁提交；填写后可提交，成功 → login 持久化 + onLogin", async () => {
    const onLogin = vi.fn();
    apiMock.mockResolvedValue({ ok: true, name: "lixb" });
    const { container } = render(<LoginPage onLogin={onLogin} />);

    const submit = screen.getByRole("button", { name: /登录/ });
    expect(submit).toBeDisabled(); // 空 token 禁提交

    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "lixb" } });
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "tok-1" } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    // 成功路径：login 写入 store/localStorage，onLogin 被调
    await vi.waitFor(() => expect(onLogin).toHaveBeenCalledTimes(1));
    expect(useAuth.getState().operator).toBe("lixb");
    expect(useAuth.getState().authRequired).toBe(false);
    expect(localStorage.getItem("pi:auth-name")).toBe("lixb");
    expect(localStorage.getItem("pi:auth-token")).toBe("tok-1");
    expect(container.querySelector(".login-error")).toBeNull();
  });

  test("401 → 展示服务端错误文案，不进入主界面", async () => {
    const onLogin = vi.fn();
    apiMock.mockRejectedValue(Object.assign(new Error("用户名或 token 不正确"), { status: 401 }));
    render(<LoginPage onLogin={onLogin} />);
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "lixb" } });
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "bad" } });
    fireEvent.click(screen.getByRole("button", { name: /登录/ }));
    await vi.waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("用户名或 token 不正确"));
    expect(onLogin).not.toHaveBeenCalled();
    expect(localStorage.getItem("pi:auth-token")).toBeNull();
  });

  test("登录请求带 name+token 载荷（走 /auth/login）", async () => {
    apiMock.mockResolvedValue({ ok: true, name: "xiaowang" });
    render(<LoginPage onLogin={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "xiaowang" } });
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "t2" } });
    fireEvent.click(screen.getByRole("button", { name: /登录/ }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/auth/login", { name: "xiaowang", token: "t2" }));
  });
});
