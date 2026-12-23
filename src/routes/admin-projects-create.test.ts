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
  test("D-4 边界：登记=纯账本操作（零下发零弹卡）；响应含新 note 与目录提示；云端 projects/ 不建目录", async () => {
    const NAME = "projcr-success";
    const { runnerId, token } = registerRunner("projcr-runner", ["bash", "read"]);
    const res = await create(call({ name: NAME, runnerId, localPath: "/Users/lixb/code/demo" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    // 登记即完成：无 localCreate 下发（旧实现 mkdir+cat 弹确认卡是流程断点）
    expect(body.localCreate).toBeUndefined();
    expect(body.note).toContain("首次开发时由你的客户端创建");
    expect(body.note).toContain("/Users/lixb/code/demo");
    // 云端零文件操作：projects/ 下没有该目录（不 mkdir）
    expect(existsSync(join(WF_ROOT, "projects", NAME))).toBe(false);
    // 注册表已登记（元数据事实源）
    expect(getProjectRunner(NAME)?.runnerId).toBe(runnerId);
    expect(getProjectRunner(NAME)?.localPath).toBe("/Users/lixb/code/demo");
    // runner 的 capability 队列无任务（纯账本，零下发）
    const pr = pollForRunner(runnerId, token);
    expect(pr.ok && (pr.calls?.length ?? 0)).toBe(0);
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

  test("D-4 边界：登记不再依赖 runner 能力（纯账本操作，旧 localCreate 降级逻辑退役）", async () => {
    const NAME = "projcr-degrade";
    const { runnerId } = registerRunner("projcr-readonly", ["read"]); // 在线但无 bash 能力
    const res = await create(call({ name: NAME, runnerId }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, name: NAME, runner: runnerId });
    expect(body.localCreate).toBeUndefined(); // 零下发
    expect(getProjectRunner(NAME)?.runnerId).toBe(runnerId);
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
