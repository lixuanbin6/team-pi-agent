// admin-projects-create.test.ts — 模式 C 本机模式：POST /projects/create 第三形态 runner
// 登记/响应形状/云端不 mkdir/runner 不在线 400/重复 409/通知创建失败降级（登记不回滚）。
// 隔离：PI_WORKFLOWS_ROOT 由 bunfig preload 指向临时目录（注册表/runners.json/projects/ 都落在里面）。
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { adminRoutes, type AdminDeps } from "./admin";
import { WF_ROOT } from "../core/paths";
import { registerRunner, revokeRunner, pollForRunner, resultForRunner, __resetRunnerQueueForTest } from "../core/runner-hub";
import { getProjectRunner, listRegistered } from "../core/projects-registry";

const deps: AdminDeps = {
  currentWorkspace: () => "demo", setCurrentWorkspace: () => {}, workspaceFile: () => "",
  reloadSessions: () => 0,
  testMcp: async () => ({ ok: true, message: "" }),
  refreshProviderModelsAndReload: async () => ({ endpoint: "", models: [] }),
  runTask: async () => ({}),
  memCfgCurrent: () => null,
  disposeSessionsOfRole: () => 0, disposeSessionsOfRoles: () => 0,
};
const create = adminRoutes(deps)["POST /projects/create"]!;
const call = (body: unknown) => new Request("http://local/projects/create", { method: "POST", body: JSON.stringify(body) });

describe("POST /projects/create：runner 本机模式形态", () => {
  test("登记成功：响应含 ok/name/runner/note；云端 projects/ 不建目录；通知创建钉定到该 runner 并回真结果", async () => {
    const NAME = "projcr-success";
    const { runnerId, token } = registerRunner("projcr-runner", ["bash", "read"]);
    const p = create(call({ name: NAME, runnerId, localPath: "/Users/lixb/code/demo" }));
    await new Promise((r) => setTimeout(r, 20)); // handler 同步跑到 await 入队
    const pr = pollForRunner(runnerId, token); // 领走钉定调用
    expect(pr.ok && pr.calls[0]?.tool === "bash").toBe(true);
    const cmd = (pr.ok ? (pr.calls[0]?.args as any)?.command : "") ?? "";
    expect(cmd).toContain("mkdir -p '/Users/lixb/code/demo'"); // localPath 单引号字面路径
    expect(cmd).toContain("workspace.json"); // 本地 workspace.json 由 runner 创建
    resultForRunner(runnerId, token, pr.ok ? pr.calls[0]!.callId : "", { ok: true, result: "created" });
    const res = await p;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, name: NAME, runner: runnerId, note: "项目文件由 runner 在本机管理", localCreate: { ok: true } });
    // 云端零文件操作：projects/ 下没有该目录（不 mkdir）
    expect(existsSync(join(WF_ROOT, "projects", NAME))).toBe(false);
    // 注册表已登记（元数据事实源）
    expect(getProjectRunner(NAME)?.runnerId).toBe(runnerId);
    expect(getProjectRunner(NAME)?.localPath).toBe("/Users/lixb/code/demo");
  });

  test("runner 不在线/未注册 → 400（不登记）；空名 → 400", async () => {
    const { runnerId } = registerRunner("projcr-offline", ["bash"]);
    revokeRunner("projcr-offline"); // 注册后吊销 → 不在线
    const r1 = await create(call({ name: "projcr-x1", runnerId }));
    expect(r1.status).toBe(400);
    expect((await r1.json()).error).toContain("不在线或未注册");
    expect(getProjectRunner("projcr-x1")).toBeUndefined(); // 拒绝时未写注册表
    const r2 = await create(call({ name: "", runnerId: "r-whatever" }));
    expect(r2.status).toBe(400);
  });

  test("重复登记 → 409（注册表同名冲突；首个登记不受影响）", async () => {
    const NAME = "projcr-dup";
    const { runnerId, token } = registerRunner("projcr-dup-runner", ["bash"]);
    const p1 = create(call({ name: NAME, runnerId }));
    await new Promise((r) => setTimeout(r, 20));
    const pr = pollForRunner(runnerId, token);
    if (pr.ok && pr.calls[0]) resultForRunner(runnerId, token, pr.calls[0].callId, { ok: true });
    expect((await p1).status).toBe(200);
    const r2 = await create(call({ name: NAME, runnerId }));
    expect(r2.status).toBe(409);
    expect((await r2.json()).error).toContain("已登记");
  });

  test("在线 runner 未声明 bash → 通知创建降级（localCreate.ok=false 带原因），登记不回滚", async () => {
    const NAME = "projcr-degrade";
    const { runnerId } = registerRunner("projcr-readonly", ["read"]); // 在线但无 bash 能力
    const res = await create(call({ name: NAME, runnerId }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, name: NAME, runner: runnerId, note: "项目文件由 runner 在本机管理" });
    expect(body.localCreate.ok).toBe(false);
    expect(body.localCreate.error).toContain("bash");
    // 登记（元数据）是事实源，不回滚
    expect(getProjectRunner(NAME)?.runnerId).toBe(runnerId);
    expect(existsSync(join(WF_ROOT, "projects", NAME))).toBe(false);
  });
});

describe("POST /projects/create：runner 形态登记后看板可见", () => {
  test("listRegistered 含 runner 归属与本机路径（看板 join 数据源）", async () => {
    const NAME = "projcr-board";
    const { runnerId, token } = registerRunner("projcr-board-runner", ["bash"]);
    const p = create(call({ name: NAME, runnerId }));
    await new Promise((r) => setTimeout(r, 20));
    const pr = pollForRunner(runnerId, token);
    if (pr.ok && pr.calls[0]) resultForRunner(runnerId, token, pr.calls[0].callId, { ok: true });
    await p;
    const row = listRegistered().find((x) => x.name === NAME);
    expect(row).toBeDefined();
    expect(row?.runnerId).toBe(runnerId);
    expect(row?.runnerOnline).toBe(true);
  });
});
