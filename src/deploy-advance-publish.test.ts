// deploy-advance-publish.test.ts — agent.advance + publish 块全链路（PLAN-DEPLOY-CONFIG-UI 阶段 1 验收核心）：
//   deployed 确认带 publish → 校验 → workspace.json 落盘（审计）→ 按 publish 触发（fake 适配器，不触网）；
//   已有块 + 不带 publish → 按既有块触发；无块无 publish → 现状零副作用；校验失败 → 400 语义不落盘不推进。
// deploy.json 走 TEAM_PI_DEPLOY_FILE 临时文件；publish 块落 preload 临时 WF_ROOT（不碰生产）。
import { describe, expect, test, afterAll, beforeAll, beforeEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance, busyTickets } from "./core/agent";
import { loadState, saveState } from "./core/tickets";
import { registerDeployAdapter, unregisterDeployAdapter, type DeployAdapter, type DeployRequest } from "./core/deploy/adapter";
import { clearDeployConfigCache } from "./core/deploy/config";
import { readAudit } from "./core/audit";

const dir = mkdtempSync(join(tmpdir(), "deploy-adv-"));
const deployFile = join(dir, "deploy.json");
const PROJECT = "proj-advpub"; // 本文件专用项目名（避免同进程其他测试互踩 workspace.json）
const SUFX = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const ids: string[] = [];

// fake 适配器：立即终态 success；记录触发请求（验证 envParams 翻译/目标直传）
const requests: DeployRequest[] = [];
const fakeAdv: DeployAdapter = {
  name: "fake-adv",
  deploy: async (req) => { requests.push(req); return { deployId: `A-${requests.length}` }; },
  status: async () => ({ state: "success", detail: "构建成功" }),
};
const PUB = { connection: "dev", target: "job-adv", envParams: { test: "prestg-hlk" }, params: { branch: "origin/main" } };

const mkTicket = (stage = "testing"): string => {
  const id = `ADVP-${ids.length + 1}-${SUFX}`;
  ids.push(id);
  const s = loadState();
  s.tickets[id] = { id, stage: stage as any, updatedAt: new Date().toISOString(), project: PROJECT };
  saveState(s);
  return id;
};
const wsFile = () => join(PROJECT_PATH(), "workspace.json");
function PROJECT_PATH() { return process.env.PI_WORKFLOWS_ROOT ? join(process.env.PI_WORKFLOWS_ROOT, "projects", PROJECT) : "/nonexistent"; }
const waitForDeploy = async (id: string, want: string, ms = 3000): Promise<boolean> => {
  const t0 = Date.now();
  for (;;) {
    const st = loadState().tickets[id]?.deploy?.state;
    if (st === want) return true;
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
};

beforeAll(() => {
  registerDeployAdapter(fakeAdv);
  // deploy.json 临时文件：轮询参数压到最快（测试不等真实 10s/30min）
  mkdirSync(dir, { recursive: true });
  writeFileSync(deployFile, JSON.stringify({
    connections: { dev: { adapter: "fake-adv", options: { url: "https://adv.test" } } },
    environments: [{ id: "test", label: "测试环境" }],
    poll: { intervalMs: 1, timeoutMs: 300 },
  }));
  process.env.TEAM_PI_DEPLOY_FILE = deployFile;
  clearDeployConfigCache();
});
afterAll(() => {
  unregisterDeployAdapter("fake-adv");
  delete process.env.TEAM_PI_DEPLOY_FILE;
  clearDeployConfigCache();
  const s = loadState();
  for (const id of ids) delete s.tickets[id];
  saveState(s);
  rmSync(join(PROJECT_PATH()), { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { requests.length = 0; });

describe("首次发布引导：无块 + advance 带 publish → 落盘 + 触发", () => {
  test("confirm 通过后 workspace.json 落 publish 块，随后按块触发发布（环境翻译成参数值）", async () => {
    try { rmSync(join(PROJECT_PATH()), { recursive: true, force: true }); } catch {}
    const id = mkTicket("testing");
    const r = await advance(id, "deployed", true, { environment: "test", publish: { ...PUB } });
    expect(r.stage).toBe("deployed");
    // 落盘：projects/<ws>/workspace.json 有 publish 块（合并写保留 name/kind）
    expect(existsSync(wsFile())).toBe(true);
    const ws = JSON.parse(readFileSync(wsFile(), "utf8"));
    expect(ws).toMatchObject({ name: PROJECT, kind: "project", publish: PUB });
    // 审计留痕（连接/目标名，零参数值）
    const hit = readAudit().find((e) => e.action === "deploy.publish.save" && e.object === PROJECT);
    expect(hit?.detail).toContain("connection=dev");
    expect(hit?.detail).toContain("target=job-adv");
    expect(hit?.detail).not.toContain("prestg-hlk");
    // 触发：后台发布到终态 success；适配器收到翻译后的参数值 + 连接 options
    expect(await waitForDeploy(id, "success")).toBe(true);
    expect(requests[0]).toMatchObject({
      ticketId: id, project: PROJECT,
      environment: "prestg-hlk",                       // ← envParams[test] 翻译结果
      target: { id: "job-adv", params: { branch: "origin/main" } },
      options: { url: "https://adv.test" },
    });
    expect(loadState().tickets[id]!.deploy).toMatchObject({ state: "success", adapter: "fake-adv", target: "job-adv" });
  });
});

describe("已有 publish 块：advance 不带 publish → 按既有块触发", () => {
  test("块已在 workspace.json（或上一引导写入）→ deployed 确认直接按块发布", async () => {
    const id = mkTicket("testing");
    const r = await advance(id, "deployed", true, { environment: "test" }); // 不带 publish
    expect(r.stage).toBe("deployed");
    expect(await waitForDeploy(id, "success")).toBe(true);
    expect(requests[0]).toMatchObject({ target: { id: "job-adv" }, environment: "prestg-hlk" }); // 既有块 + 既有翻译
  });
});

describe("无块无 publish = 现状（零副作用）", () => {
  test("deployed 确认不带 publish 且项目无块 → 不触发、不写任何发布状态/事件", async () => {
    try { rmSync(join(PROJECT_PATH()), { recursive: true, force: true }); } catch {}
    const id = mkTicket("testing");
    const r = await advance(id, "deployed", true);
    expect(r.stage).toBe("deployed");
    await new Promise((res) => setTimeout(res, 80)); // 给后台任务（若有）留窗口
    expect(requests).toEqual([]);
    expect(loadState().tickets[id]!.deploy).toBeUndefined();
    expect((loadState().tickets[id]!.events ?? []).filter((e: any) => e.type === "deploy" || e.type === "deploy-done")).toEqual([]);
    expect(existsSync(wsFile())).toBe(false); // 没有块也不该凭空造 workspace.json
  });
});

describe("校验失败 = 400 语义：不落盘、不推进", () => {
  test("publish 引用未知连接 → advance 抛错；stage 停留 testing、workspace.json 未写、无发布痕迹", async () => {
    try { rmSync(join(PROJECT_PATH()), { recursive: true, force: true }); } catch {}
    const id = mkTicket("testing");
    await expect(advance(id, "deployed", true, { publish: { connection: "ghost", target: "job-x" } }))
      .rejects.toMatchObject({ message: expect.stringMatching(/ghost 未在部署配置里定义/) });
    // 状态未推进（校验挡在状态变更之前）
    expect(loadState().tickets[id]!.stage).toBe("testing");
    expect(existsSync(wsFile())).toBe(false);
    expect(requests).toEqual([]);
    expect(busyTickets.has(id)).toBe(false); // finally 释放互斥
  });
  test("publish 缺 target → 同样挡在推进之前", async () => {
    const id = mkTicket("testing");
    await expect(advance(id, "deployed", true, { publish: { connection: "dev", target: "  " } }))
      .rejects.toMatchObject({ message: expect.stringMatching(/target 不能为空/) });
    expect(loadState().tickets[id]!.stage).toBe("testing");
    expect(existsSync(wsFile())).toBe(false);
  });
});
