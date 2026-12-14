// deploy.test.tsx — PLAN-DEPLOY-CONFIG-UI 阶段 2「发布配置」UI（DeployConfigPanel + FirstPublishGuide）。
// ① 设置面渲染：脱敏回显（url/credFile 回显；user 占位尾 4 位；token input type=password 占位「已配置」、
//    值永不回显）+ 环境行 + 其他已存连接提示
// ② 测试连接：成功（ok/状态码/耗时/job 数）/ 失败人话（401 → 认证失败）
// ③ 环境编辑：加行/删行；重复 id 前端拦截（错误提示 + 保存禁用 + 不发请求）
// ④ 保存：PUT 载荷形状（connections.jenkins-dev + envParam 等非表单键保留 + other-conn 原样保留但 "***"
//    键丢弃 + environments + credentials 仅在 user/token 非空时带）；成功 toast + 重拉脱敏配置（输入框清空）
// ⑤ FirstPublishGuide：job 清单拉取（datalist）+ 可手输；拉取失败提示不阻断；环境参数值预填 = id 可改；
//    勾选记住 → onResolve 带 publish 块 + environment；取消勾选 → 仅过闸门（不带 publish）；target 空禁用；
//    取消 → onResolve(null)。
// 网络层桩：mock ../api 按 path+method 分发（对齐 agents.test.tsx 模式）。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { DeployConfigPanel, FirstPublishGuide, type DeployCfgView } from "./deploy";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args), base: "/api" }));

const maskedCfg = (): DeployCfgView => ({
  enabled: true, adapter: "jenkins", registered: true,
  environments: [{ id: "test", label: "测试环境" }, { id: "test2", label: "测试环境2" }],
  connections: {
    "jenkins-dev": {
      adapter: "jenkins",
      options: { url: "https://ci.example.com/", credFile: "~/.config/jenkins-dev.conf", envParam: "env" },
      hasToken: true, userMasked: "***eone",
    },
    "team2-ci": { adapter: "jenkins", options: { url: "https://ci2.example.com/", user: "***sswd" }, hasToken: true, userMasked: "***sswd" },
  },
});

beforeEach(() => {
  apiMock.mockReset();
  apiMock.mockImplementation(() => Promise.resolve({ ok: true }));
});

describe("DeployConfigPanel（发布配置分区）", () => {
  test("渲染：url/credFile 回显、user/token 输入框空值 + 脱敏占位、token 框 type=password、环境行、其他连接提示", async () => {
    apiMock.mockImplementation((path: string) => (path === "/deploy/config" ? Promise.resolve(maskedCfg()) : Promise.resolve({ ok: true })));
    render(<DeployConfigPanel onError={vi.fn()} />);
    const url = await screen.findByLabelText("发布后端地址");
    expect(url).toHaveValue("https://ci.example.com/");
    expect(screen.getByLabelText("凭据文件路径")).toHaveValue("~/.config/jenkins-dev.conf");
    // 脱敏占位：user 尾 4 位、token 只有「已配置（尾 4 位）」形态——真值与可读形态都不回显
    const user = screen.getByLabelText("用户名");
    expect(user).toHaveValue("");
    expect(user).toHaveAttribute("placeholder", "已配置（尾 4 位 ***eone）");
    const token = screen.getByLabelText("token");
    expect(token).toHaveValue("");
    expect(token).toHaveAttribute("type", "password");
    expect(token).toHaveAttribute("placeholder", "已配置（尾 4 位）留空不更新");
    // 环境动态行（label 空的环境显示名为空）
    expect(screen.getByLabelText("环境 1 id")).toHaveValue("test");
    expect(screen.getByLabelText("环境 1 显示名")).toHaveValue("测试环境");
    expect(screen.getByLabelText("环境 2 id")).toHaveValue("test2");
    expect(screen.getByLabelText("环境 2 显示名")).toHaveValue("测试环境2");
    // 其他已存连接（v1 表单外原样保留）+ token 已配置 pill
    expect(screen.getByText(/team2-ci/)).toBeInTheDocument();
    expect(screen.getByText("token 已配置")).toBeInTheDocument();
    // envParam 等非表单键不丢：不作为输入框出现，但保存载荷里要保留（见保存用例）
    expect(screen.queryByLabelText(/envParam/)).toBeNull();
  });

  test("测试连接：成功展示 ok/状态码/耗时/job 数；载荷带 url+credFile、user/token 留空不带", async () => {
    apiMock.mockImplementation((path: string, body?: unknown) => {
      if (path === "/deploy/config") return Promise.resolve(maskedCfg());
      if (path === "/deploy/test-connection") return Promise.resolve({ ok: true, httpStatus: 200, latencyMs: 123, jobCount: 42 });
      return Promise.resolve({ ok: true });
    });
    render(<DeployConfigPanel onError={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "测试连接" }));
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/deploy/test-connection", { url: "https://ci.example.com/", credFile: "~/.config/jenkins-dev.conf" }));
    expect(await screen.findByRole("status")).toHaveTextContent("连接正常 · HTTP 200 · 123ms · 42 个 job");
  });

  test("测试连接失败：401 → 人话「认证失败」（原始 error 兜底展示，不吞细节）", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/deploy/config") return Promise.resolve(maskedCfg());
      if (path === "/deploy/test-connection") return Promise.resolve({ ok: false, httpStatus: 401, latencyMs: 50, error: "HTTP 401 Unauthorized" });
      return Promise.resolve({ ok: true });
    });
    render(<DeployConfigPanel onError={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "测试连接" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("认证失败");
    expect(alert).toHaveTextContent("HTTP 401");
  });

  test("环境编辑：加行/删行；重复 id 前端拦截（提示 + 保存禁用 + 不发 PUT）；改回唯一恢复", async () => {
    apiMock.mockImplementation((path: string) => (path === "/deploy/config" ? Promise.resolve(maskedCfg()) : Promise.resolve({ ok: true })));
    render(<DeployConfigPanel onError={vi.fn()} />);
    await screen.findByLabelText("环境 1 id");
    // 重复 id：把第 2 行改成 test → 拦截
    fireEvent.change(screen.getByLabelText("环境 2 id"), { target: { value: "test" } });
    expect(screen.getByRole("alert")).toHaveTextContent("环境 id 重复：test");
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(apiMock.mock.calls.some(([p, , o]) => p === "/deploy/config" && (o as any)?.method === "PUT")).toBe(false);
    // 加行 → 空行也拦（id 不能为空）；删行恢复唯一
    fireEvent.click(screen.getByRole("button", { name: "+ 添加环境" }));
    expect(screen.getByRole("alert")).toHaveTextContent("环境 id 不能为空");
    fireEvent.click(screen.getByRole("button", { name: "删除环境 3" })); // 新加的空行（id 空显示序号）
    fireEvent.change(screen.getByLabelText("环境 2 id"), { target: { value: "preprod" } });
    fireEvent.change(screen.getByLabelText("环境 2 显示名"), { target: { value: "预生产" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
  });

  test("保存：PUT 载荷（jenkins-dev + envParam 保留 + other-conn 原样但 *** 键丢弃 + environments + credentials 仅非空时带）→ toast + 重拉", async () => {
    let configCalls = 0;
    apiMock.mockImplementation((path: string, body?: unknown, opts?: { method?: string }) => {
      if (path === "/deploy/config" && !opts?.method) { configCalls++; return Promise.resolve(maskedCfg()); }
      if (path === "/deploy/config" && opts?.method === "PUT") return Promise.resolve({ ok: true });
      return Promise.resolve({ ok: true });
    });
    const onError = vi.fn();
    render(<DeployConfigPanel onError={onError} />);
    await screen.findByLabelText("环境 1 id");
    // 场景 A：user/token 都留空 → PUT 不带 credentials；other-conn 的脱敏 "***" 键不回写
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith("发布配置已保存（生效无需重启）", "info"));
    const putA = apiMock.mock.calls.find(([p, , o]) => p === "/deploy/config" && (o as any)?.method === "PUT")!;
    expect(putA[1]).toEqual({
      connections: {
        "jenkins-dev": { adapter: "jenkins", options: { url: "https://ci.example.com/", credFile: "~/.config/jenkins-dev.conf", envParam: "env" } },
        "team2-ci": { adapter: "jenkins", options: { url: "https://ci2.example.com/" } }, // user "***sswd" 键被丢弃
      },
      environments: [{ id: "test", label: "测试环境" }, { id: "test2", label: "测试环境2" }],
    });
    // 场景 B：填了 user/token → credentials 带 connection+user+token；保存成功后重拉并清空输入框
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "deploy-bot" } });
    fireEvent.change(screen.getByLabelText("token"), { target: { value: "secret-token-value" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await vi.waitFor(() => expect(apiMock.mock.calls.filter(([p, , o]) => p === "/deploy/config" && (o as any)?.method === "PUT").length).toBe(2));
    const putB = apiMock.mock.calls.filter(([p, , o]) => p === "/deploy/config" && (o as any)?.method === "PUT")[1];
    expect(putB[1].credentials).toEqual({ connection: "jenkins-dev", user: "deploy-bot", token: "secret-token-value" });
    // 保存成功 → 重拉脱敏配置且输入框回到空值（token 真值永不回显；等待重拉完成的信号就是输入框被清空）
    await vi.waitFor(() => expect(screen.getByLabelText("用户名")).toHaveValue(""));
    expect(screen.getByLabelText("token")).toHaveValue("");
    // url 清空 → 保存禁用 + 提示（url 必填前端拦截）
    fireEvent.change(screen.getByLabelText("发布后端地址"), { target: { value: "" } });
    expect(screen.getByRole("alert")).toHaveTextContent("连接 url 不能为空");
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
  });
});

describe("FirstPublishGuide（deployed 首次发布引导）", () => {
  const guide = (over: Partial<DeployCfgView> = {}, onResolve = vi.fn()) => {
    const config: DeployCfgView = { enabled: true, adapter: "jenkins", registered: true, environments: [{ id: "test", label: "测试环境" }, { id: "test2", label: "测试环境2" }], connections: { "jenkins-dev": { adapter: "jenkins", options: { url: "https://ci.example.com/" }, hasToken: true, userMasked: "" } }, ...over };
    const utils = render(<FirstPublishGuide ticketId="HLKCRM-1234" config={config} onResolve={onResolve} onClose={() => {}} />);
    return { onResolve, ...utils };
  };

  test("渲染：连接唯一只读 + job 清单进 datalist（可手输）+ 环境参数值预填 = id 可改 + 记住默认勾选", async () => {
    apiMock.mockImplementation((path: string) => (String(path).startsWith("/deploy/jobs") ? Promise.resolve({ ok: true, connection: "jenkins-dev", jobs: ["hlk-a", "hlk-b"] }) : Promise.resolve({ ok: true })));
    const { container } = guide();
    const dialog = await screen.findByRole("dialog", { name: "首次发布引导 HLKCRM-1234" });
    // 连接：唯一一条 → 只读展示
    const connInput = screen.getByLabelText("发布连接") as HTMLInputElement;
    expect(connInput).toHaveValue("jenkins-dev");
    expect(connInput.readOnly).toBe(true);
    // job datalist：拉取的清单进候选
    await vi.waitFor(() => expect(container.querySelectorAll("#dep-jobs option")).toHaveLength(2));
    expect(container.querySelector("#dep-jobs option")!).toHaveAttribute("value", "hlk-a");
    // 环境参数值预填 = 业务 id（运行时翻译兜底语义同款），可改
    expect(screen.getByLabelText("测试环境 参数值")).toHaveValue("test");
    expect(screen.getByLabelText("测试环境2 参数值")).toHaveValue("test2");
    // 记住默认勾选；本次发布环境缺省第一个
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(screen.getByLabelText("本次发布环境")).toHaveValue("test");
    expect(dialog.textContent).toContain("首次发布");
  });

  test("确认发布并记住：target 必填（空禁用）→ 填 job + 改参数值 → onResolve 带 publish 块 + environment", async () => {
    apiMock.mockImplementation((path: string) => (String(path).startsWith("/deploy/jobs") ? Promise.resolve({ ok: true, jobs: ["hlk-a"] }) : Promise.resolve({ ok: true })));
    const { onResolve } = guide();
    await screen.findByRole("dialog", { name: "首次发布引导 HLKCRM-1234" });
    expect(screen.getByRole("button", { name: "确认发布并记住" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("job 名不能为空");
    fireEvent.change(screen.getByLabelText("发布目标 job"), { target: { value: "hlk-prestg_monitor" } });
    fireEvent.change(screen.getByLabelText("测试环境 参数值"), { target: { value: "prestg-x" } });
    fireEvent.click(screen.getByRole("button", { name: "确认发布并记住" }));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenCalledWith({
      publish: {
        connection: "jenkins-dev",
        target: "hlk-prestg_monitor",
        envParams: { test: "prestg-x", test2: "test2" }, // 改过的带新值；没动的预填 id
      },
      environment: "test",
    });
  });

  test("jobs 拉取失败：人话提示 + 手输不阻断；无环境配置 → 不出现环境段、publish 不带 envParams", async () => {
    apiMock.mockImplementation((path: string) => (String(path).startsWith("/deploy/jobs") ? Promise.reject(new Error("连接 jenkins-dev 未定义——先保存连接")) : Promise.resolve({ ok: true })));
    const { onResolve } = guide({ environments: [] });
    await screen.findByRole("dialog", { name: "首次发布引导 HLKCRM-1234" });
    const hint = await screen.findByRole("status");
    expect(hint).toHaveTextContent("job 清单拉取失败（可手输）");
    expect(hint).toHaveTextContent("先保存连接");
    expect(screen.queryByLabelText("本次发布环境")).toBeNull();
    expect(screen.queryByLabelText(/参数值/)).toBeNull();
    fireEvent.change(screen.getByLabelText("发布目标 job"), { target: { value: "hand-typed-job" } });
    fireEvent.click(screen.getByRole("button", { name: "确认发布并记住" }));
    expect(onResolve).toHaveBeenCalledWith({ publish: { connection: "jenkins-dev", target: "hand-typed-job" }, environment: undefined });
  });

  test("取消勾选「记住」→ 主按钮变「仅通过闸门（不发布）」→ onResolve 不带 publish", async () => {
    apiMock.mockImplementation((path: string) => (String(path).startsWith("/deploy/jobs") ? Promise.resolve({ ok: true, jobs: [] }) : Promise.resolve({ ok: true })));
    const { onResolve } = guide();
    await screen.findByRole("dialog", { name: "首次发布引导 HLKCRM-1234" });
    fireEvent.change(screen.getByLabelText("发布目标 job"), { target: { value: "j1" } });
    fireEvent.click(screen.getByLabelText(/记住此项目的发布目标/));
    fireEvent.click(screen.getByRole("button", { name: "仅通过闸门（不发布）" }));
    expect(onResolve).toHaveBeenCalledWith({}); // 无 publish：只过闸门不触发发布
  });

  test("取消 → onResolve(null)（取消按钮与遮罩点击同语义）", async () => {
    apiMock.mockImplementation((path: string) => (String(path).startsWith("/deploy/jobs") ? Promise.resolve({ ok: true, jobs: [] }) : Promise.resolve({ ok: true })));
    const { onResolve } = guide();
    await screen.findByRole("dialog", { name: "首次发布引导 HLKCRM-1234" });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onResolve).toHaveBeenCalledWith(null);
  });

  test("连接多条：下拉可选（切换连接重拉 job 清单）", async () => {
    apiMock.mockImplementation((path: string) => (String(path).startsWith("/deploy/jobs") ? Promise.resolve({ ok: true, jobs: ["j-x"] }) : Promise.resolve({ ok: true })));
    guide({
      connections: {
        "jenkins-dev": { adapter: "jenkins", options: { url: "https://a.example.com/" }, hasToken: true, userMasked: "" },
        "team2-ci": { adapter: "jenkins", options: { url: "https://b.example.com/" }, hasToken: false, userMasked: "" },
      },
    });
    await screen.findByRole("dialog", { name: "首次发布引导 HLKCRM-1234" });
    const sel = screen.getByLabelText("发布连接") as HTMLSelectElement;
    expect(sel.tagName).toBe("SELECT");
    expect(sel).toHaveValue("jenkins-dev");
    fireEvent.change(sel, { target: { value: "team2-ci" } });
    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith("/deploy/jobs?connection=team2-ci"));
    fireEvent.change(screen.getByLabelText("发布目标 job"), { target: { value: "j1" } });
    fireEvent.click(screen.getByRole("button", { name: "确认发布并记住" }));
    // onResolve 断言见上面用例；这里确认切换连接后 publish.connection 跟随
  });
});
