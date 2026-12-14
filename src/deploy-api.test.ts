// deploy-api.test.ts — 发布配置域 HTTP 契约 v2（PLAN-DEPLOY-CONFIG-UI 阶段 1）：
//   GET /deploy/config 脱敏（hasToken 布尔 + user 尾4位，token 零返回）/ PUT 校验矩阵 + 凭据文件合并写（600、保留无关键）
//   / **全响应零 token 断言**（响应体 + 审计 + console）/ jobs 代理（成功/401 分类/超时/缺配置人话）
//   / test-connection / GET /projects/:ws/publish / POST /advance 的 publish 校验与透传。
import { describe, expect, test, afterAll, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deployRoutes } from "./routes/deploy";
import { ticketsRoutes, type TicketDeps } from "./routes/tickets";
import { withRouteParam } from "./routes/types";
import { loadState, saveState } from "./core/tickets";
import { registerDeployAdapter, unregisterDeployAdapter, type DeployAdapter } from "./core/deploy/adapter";
import { readAudit } from "./core/audit";
import { loadDeployConfig, clearDeployConfigCache } from "./core/deploy/config";
import { WF_ROOT } from "./core/paths";
import type { DeployConfig } from "./core/deploy/config";

const dir = mkdtempSync(join(tmpdir(), "deploy-api2-"));
const deployFile = join(dir, "deploy.json");
const credFile = join(dir, "jenkins-route.conf");
const TOKEN = "tk-ROUTE-SECRET-do-not-leak";
const OLD_TOKEN = "tk-old-leaked-before";
const URLX = "https://ci-route.test";

// ---- fake 适配器（jobs 行为按场景切换；不发真实网络）----
let jobsImpl: (() => Promise<string[]>) | null = null;
const routeAdapter: DeployAdapter = {
  name: "route-ci",
  deploy: async () => ({ deployId: "R-1" }),
  status: async () => ({ state: "success" }),
  jobs: async () => (jobsImpl ? jobsImpl() : Promise.resolve(["job-a", "job-b"])),
};
// 无 jobs 能力的适配器（「不支持清单」分支）
const plainAdapter: DeployAdapter = { name: "plain-ci", deploy: async () => ({ deployId: "P-1" }), status: async () => ({ state: "success" }) };

// 清掉本机可能导出的 Jenkins 环境变量（凭据解析 env 优先，测试要确定性）
const ENV_KEYS = ["JENKINS_URL", "JENKINS_USER", "JENKINS_TOKEN"] as const;
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  registerDeployAdapter(routeAdapter);
  registerDeployAdapter(plainAdapter);
});
afterAll(() => {
  unregisterDeployAdapter("route-ci");
  unregisterDeployAdapter("plain-ci");
  for (const k of ENV_KEYS) { if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k]; else delete process.env[k]; }
  clearDeployConfigCache();
  rmSync(dir, { recursive: true, force: true });
  rmSync(join(WF_ROOT, "projects", "pub-api-ws"), { recursive: true, force: true });
});

const CFG: DeployConfig = {
  connections: { dev: { adapter: "route-ci", options: { url: URLX, credFile: credFile } } },
  environments: [{ id: "test", label: "测试环境" }, { id: "test2", label: "测试环境2" }],
};

const get = (table: Record<string, any>, key: string, path: string, params: Record<string, string> = {}) => {
  let req = new Request(`http://kernel.test${path}`, { method: "GET" });
  for (const [k, v] of Object.entries(params)) req = withRouteParam(req, k, v);
  return table[key](req);
};
const send = (table: Record<string, any>, key: string, body: unknown) =>
  table[key](new Request("http://kernel.test/x", { method: key.startsWith("PUT") ? "PUT" : "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

/** console 捕获（零 token 断言用）：包住 log/warn/error 收集输出，finally 恢复 */
async function withCapturedConsole(fn: () => Promise<Response> | Response): Promise<{ result: Response; lines: string[] }> {
  const lines: string[] = [];
  const orig = [console.log, console.warn, console.error];
  const grab = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  console.log = grab; console.warn = grab; console.error = grab;
  try { return { result: (await fn()) as Response, lines }; }
  finally { console.log = orig[0]; console.warn = orig[1]; console.error = orig[2]; }
}

describe("GET /deploy/config（脱敏：token 零返回）", () => {
  test("连接脱敏：hasToken 布尔 + userMasked 尾4位 + options 引用透传；兼容字段保留", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(credFile, `OTHER=keep\nJENKINS_URL=${URLX}\nJENKINS_USER=someone\nJENKINS_TOKEN=${TOKEN}\n`);
    const table = deployRoutes({ config: () => CFG });
    const body: any = await (await get(table, "GET /deploy/config", "/deploy/config")).json();
    expect(body.enabled).toBe(true);
    expect(body.adapter).toBe("route-ci");      // v1 兼容字段（首连接适配器）
    expect(body.registered).toBe(true);
    expect(body.environments).toEqual([{ id: "test", label: "测试环境" }, { id: "test2", label: "测试环境2" }]);
    expect(body.connections.dev).toMatchObject({ adapter: "route-ci", options: { url: URLX, credFile }, hasToken: true, userMasked: "***eone" });
    // 全响应零 token / 零 user 明文
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain("someone");
    expect(raw).not.toContain("keep"); // OTHER 键值也不外泄（摘要只给 url/credFile/hasToken/userMasked）
  });

  test("纵深防御：手编 deploy.json 把 token/user 写进 options → 回显前打码", async () => {
    const cfg = { connections: { dev: { adapter: "route-ci", options: { url: URLX, token: TOKEN, user: "someone", apiSecret: "s3cret" } } } };
    const table = deployRoutes({ config: () => cfg as DeployConfig });
    const body: any = await (await get(table, "GET /deploy/config", "/deploy/config")).json();
    expect(body.connections.dev.options.token).toBe("***");
    expect(body.connections.dev.options.apiSecret).toBe("***");
    expect(body.connections.dev.options.user).toBe("***eone");
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    expect(JSON.stringify(body)).not.toContain("s3cret");
  });

  test("未配置 → enabled:false + connections 空对象（v1 看板静默跳过路径不破）", async () => {
    const table = deployRoutes({ config: () => null });
    const body: any = await (await get(table, "GET /deploy/config", "/deploy/config")).json();
    expect(body).toMatchObject({ enabled: false, adapter: null, registered: false, environments: [], connections: {} });
  });
});

describe("PUT /deploy/config（校验矩阵：失败一律 400 且不落盘）", () => {
  const table = () => deployRoutes({ configFile: () => deployFile });

  test("adapter 未注册 / url 空 / 环境 id 空 / 环境 id 重复 / connections 非对象 → 人话 400", async () => {
    const cases: [unknown, RegExp][] = [
      [{ connections: { dev: { adapter: "ghost-ci", options: { url: URLX } } } }, /ghost-ci 未注册/],
      [{ connections: { dev: { adapter: "route-ci", options: { url: "  " } } } }, /options\.url/],
      [{ connections: { dev: { adapter: "route-ci", options: { url: URLX } } }, environments: [{ id: "  " }] }, /id 不能为空/],
      [{ connections: { dev: { adapter: "route-ci", options: { url: URLX } } }, environments: [{ id: "test" }, { id: "test" }] }, /环境 id 重复/],
      [{ connections: [] }, /connections 必须是对象/],
    ];
    for (const [body, re] of cases) {
      const res = await send(table(), "PUT /deploy/config", body);
      expect(res.status).toBe(400);
      const j: any = await res.json();
      expect(j.error).toMatch(re);
    }
    expect(existsSync(deployFile)).toBe(false); // 校验失败不落盘
  });

  test("合法保存 → 原子落盘 + poll 保留 + 响应脱敏 + 审计零 token", async () => {
    const freshCred = join(dir, "fresh-no-cred.conf"); // 全新路径：确认「凭据文件还没写」时 hasToken:false
    writeFileSync(deployFile, JSON.stringify({ poll: { intervalMs: 7777 } }));
    const { result: res, lines } = await withCapturedConsole(() => send(table(), "PUT /deploy/config", {
      connections: { dev: { adapter: "route-ci", options: { url: URLX, credFile: freshCred } } },
      environments: [{ id: "test", label: "测试环境" }],
    }));
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.ok).toBe(true);
    expect(body.connections.dev.hasToken).toBe(false); // 凭据文件还没写
    expect(body.connections.dev.userMasked).toBe("");
    const saved = loadDeployConfig(deployFile);
    expect(saved?.poll?.intervalMs).toBe(7777); // poll 不在表单里：读盘上现值保留
    expect(saved?.connections?.dev?.options?.url).toBe(URLX);
    const auditHit = readAudit().find((e) => e.action === "deploy.config.save");
    expect(auditHit?.detail).toContain("dev");
    // 零 token：响应体 + 审计 + console 全不含（此用例没写 token，但响应/审计也不该出现意外的敏感串）
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    for (const l of lines) expect(l).not.toContain(TOKEN);
  });
});

describe("PUT credentials：凭据文件合并写（600 / 保留无关键 / 全响应零 token）", () => {
  test("user/token 落凭据文件；OTHER 键保留；旧 token 被替换；权限 600；响应/审计/console 零 token", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(credFile, `OTHER_KEY=keep-me\nJENKINS_URL=https://old-url.test\nJENKINS_TOKEN=${OLD_TOKEN}\n`);
    const table = deployRoutes({ configFile: () => deployFile });
    const { result: res, lines } = await withCapturedConsole(() => send(table, "PUT /deploy/config", {
      connections: { dev: { adapter: "route-ci", options: { url: URLX, credFile } } },
      environments: [{ id: "test" }],
      credentials: { connection: "dev", user: "newuser", token: TOKEN },
    }));
    expect(res.status).toBe(200);
    // 合并语义：只动 JENKINS_* 三键，无关键保留
    const rec = Object.fromEntries(readFileSync(credFile, "utf8").split("\n").filter((l) => l.includes("=")).map((l) => l.split("=", 2) as [string, string]));
    expect(rec.OTHER_KEY).toBe("keep-me");
    expect(rec.JENKINS_URL).toBe(URLX);
    expect(rec.JENKINS_USER).toBe("newuser");
    expect(rec.JENKINS_TOKEN).toBe(TOKEN);
    // 权限硬要求 600
    expect(statSync(credFile).mode & 0o777).toBe(0o600);
    // **全响应零 token 断言**：响应体、审计、console 三处都不出现新/旧 token 与 user 明文
    const bodyText = JSON.stringify(await res.json());
    expect(bodyText).not.toContain(TOKEN);
    expect(bodyText).not.toContain(OLD_TOKEN);
    expect(bodyText).not.toContain("newuser");
    const audits = readAudit().slice(0, 3).map((e) => JSON.stringify(e)).join("\n");
    expect(audits).not.toContain(TOKEN);
    expect(audits).not.toContain(OLD_TOKEN);
    for (const l of lines) { expect(l).not.toContain(TOKEN); expect(l).not.toContain(OLD_TOKEN); }
    // 盘上凭据文件确实有真值（写进去了，只是任何出口都不回显）
    expect(readFileSync(credFile, "utf8")).toContain(TOKEN);
  });

  test("credentials 带空 user/token = 不更新凭据（文件内容不变），配置照常保存", async () => {
    const before = readFileSync(credFile, "utf8");
    const res = await send(deployRoutes({ configFile: () => deployFile }), "PUT /deploy/config", {
      connections: { dev: { adapter: "route-ci", options: { url: URLX, credFile } } },
      credentials: { connection: "dev", user: "", token: "" },
    });
    expect(res.status).toBe(200);
    expect(readFileSync(credFile, "utf8")).toBe(before);
  });

  test("credentials.connection 不在本次保存的 connections → 400 不落盘不写凭据", async () => {
    const before = readFileSync(credFile, "utf8"); // 前面用例已把 token 写入：断言本请求不改变凭据文件
    const res = await send(deployRoutes({ configFile: () => deployFile }), "PUT /deploy/config", {
      connections: { dev: { adapter: "route-ci", options: { url: URLX } } },
      credentials: { connection: "other", token: TOKEN },
    });
    expect(res.status).toBe(400);
    expect(readFileSync(credFile, "utf8")).toBe(before); // 凭据文件一个字节都没动
  });
});

describe("GET /deploy/jobs（代理：人话三分类）", () => {
  const table = () => deployRoutes({ config: () => CFG });

  test("缺 connection 参数 → 400；未知连接 → 404（先去保存连接的人话）", async () => {
    const r1 = await table()["GET /deploy/jobs"]!(new Request("http://x/deploy/jobs"));
    expect(r1.status).toBe(400);
    const r2 = await table()["GET /deploy/jobs"]!(new Request("http://x/deploy/jobs?connection=nope"));
    expect(r2.status).toBe(404);
    expect((await r2.json()).error).toMatch(/nope 未定义/);
  });
  test("成功 → {ok:true, jobs:[...]}", async () => {
    jobsImpl = async () => ["job-a", "job-b"];
    const res = await table()["GET /deploy/jobs"]!(new Request("http://x/deploy/jobs?connection=dev"));
    const body: any = await res.json();
    expect(body).toMatchObject({ ok: true, connection: "dev", jobs: ["job-a", "job-b"] });
  });
  test("适配器抛凭据错误 → 502 ok:false 原样透传人话（401 分类）", async () => {
    jobsImpl = async () => { throw new Error("凭据无效或权限不足（HTTP 401）——查 user/token 是否过期"); };
    const res = await table()["GET /deploy/jobs"]!(new Request("http://x/deploy/jobs?connection=dev"));
    expect(res.status).toBe(502);
    const body: any = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/HTTP 401/);
  });
  test("适配器无 jobs 能力 → 400（目标名手输的引导文案）", async () => {
    const cfg = { connections: { dev: { adapter: "plain-ci", options: { url: URLX } } } };
    const res = await deployRoutes({ config: () => cfg as DeployConfig })["GET /deploy/jobs"]!(new Request("http://x/deploy/jobs?connection=dev"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/不支持拉取 job 清单/);
  });
});

describe("POST /deploy/test-connection（注入实现；审计零 token）", () => {
  test("带 connection：透传该连接 options；结果回显；审计只记结果形态", async () => {
    const seen: any[] = [];
    const table = deployRoutes({
      config: () => CFG,
      testConnection: async (input) => { seen.push(input); return { ok: true, httpStatus: 200, latencyMs: 5, jobCount: 3 }; },
    });
    const res = await send(table, "POST /deploy/test-connection", { connection: "dev" });
    const body: any = await res.json();
    expect(body).toMatchObject({ ok: true, httpStatus: 200, latencyMs: 5, jobCount: 3 });
    expect(seen[0].options).toMatchObject({ url: URLX, credFile });
    const hit = readAudit().find((e) => e.action === "deploy.test-connection");
    expect(hit?.detail).toContain("ok=true");
    expect(hit?.detail).not.toContain(TOKEN);
  });
  test("临时 url/user/token（保存前测试）：值只透传给测试实现，不进审计", async () => {
    const seen: any[] = [];
    const table = deployRoutes({ testConnection: async (input) => { seen.push(input); return { ok: false, error: "凭据无效", latencyMs: 2 }; } });
    const res = await send(table, "POST /deploy/test-connection", { url: URLX, user: "someone", token: TOKEN });
    const body: any = await res.json();
    expect(body.ok).toBe(false);
    expect(seen[0]).toMatchObject({ url: URLX, user: "someone", token: TOKEN }); // 实现收得到（要真调后端）
    const hit = readAudit().filter((e) => e.action === "deploy.test-connection").at(-1);
    expect(JSON.stringify(hit)).not.toContain(TOKEN); // 审计零 token
    expect(JSON.stringify(hit)).not.toContain("someone");
  });
  test("既无 connection 也无 url → 400", async () => {
    const res = await send(deployRoutes({}), "POST /deploy/test-connection", {});
    expect(res.status).toBe(400);
  });
});

describe("GET /projects/:ws/publish（可选读取端点）", () => {
  test("有块 → 200 {workspace, publish}；无块 → 404 人话", async () => {
    const table = deployRoutes({});
    mkdirSync(join(WF_ROOT, "projects", "pub-api-ws"), { recursive: true });
    writeFileSync(join(WF_ROOT, "projects", "pub-api-ws", "workspace.json"), JSON.stringify({
      name: "pub-api-ws", kind: "project",
      publish: { connection: "dev", target: "job-a", envParams: { test: "prestg-hlk" } },
    }));
    const body: any = await (await get(table, "GET /projects/:ws/publish", "/projects/pub-api-ws/publish", { ws: "pub-api-ws" })).json();
    expect(body).toMatchObject({ workspace: "pub-api-ws", publish: { connection: "dev", target: "job-a" } });
    const r2 = await get(table, "GET /projects/:ws/publish", "/projects/no-such/publish", { ws: "no-such" });
    expect(r2.status).toBe(404);
  });
});

describe("GET /deploy/:ticketId（v2 兼容保留）", () => {
  const SUFX = `${Date.now()}-api`;
  const mkTicket = (extra: Record<string, unknown> = {}) => {
    const id = `DPLA2-${SUFX}-${Math.random().toString(36).slice(2, 6)}`;
    const s = loadState();
    s.tickets[id] = { id, stage: "deployed", updatedAt: new Date().toISOString(), project: "proj-x", ...extra } as any;
    saveState(s);
    return id;
  };
  afterAll(() => {
    const s = loadState();
    for (const id of Object.keys(s.tickets)) if (id.startsWith(`DPLA2-${SUFX}`)) delete s.tickets[id];
    saveState(s);
  });

  test("未知工单 404；无发布记录 → deploy:null events:[]；adapter 回落首连接适配器", async () => {
    const table = deployRoutes({ config: () => CFG });
    expect((await get(table, "GET /deploy/:ticketId", "/deploy/NOPE", { ticketId: "NOPE" })).status).toBe(404);
    const id = mkTicket();
    const body: any = await (await get(table, "GET /deploy/:ticketId", `/deploy/${id}`, { ticketId: id })).json();
    expect(body.deploy).toBeNull();
    expect(body.events).toEqual([]);
    expect(body.adapter).toBe("route-ci");
  });
});

describe("POST /advance：publish 块随 confirm 上送（kernel 校验挡在状态变更之前）", () => {
  const calls: any[] = [];
  const deps = (cfg: DeployConfig | null): TicketDeps => ({
    sessions: new Map(), busyTickets: new Set(), lastReplyOf: new Map(), lastErrorOf: new Map(),
    pendingQueue: () => [], removeQueued: () => {}, clearQueued: () => {}, pauseQueue: () => {}, resumeQueue: () => {},
    drainQueue: () => {}, watchStop: () => {}, markAborted: () => {}, disposeSession: () => {},
    advance: async (id: string, to: any, confirm?: boolean, opts?: { environment?: string; publish?: any }) => { calls.push({ id, to, confirm, opts }); return { id, stage: to }; },
    runRole: async () => ({}), autoPairRelated: async () => [], emit: () => {},
    setTicketMeta: () => ({}), currentWorkspace: () => "proj-x", workspaceFile: () => "/tmp/ws.json",
    deployConfig: () => cfg,
  }) as unknown as TicketDeps;

  const post = async (cfg: DeployConfig | null, body: object) => {
    calls.length = 0;
    const table = ticketsRoutes(deps(cfg));
    const res = await table["POST /advance"]!(new Request("http://kernel.test/advance", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() };
  };
  const PUB = { connection: "dev", target: "job-a", envParams: { test: "prestg-hlk" } };
  const CFGA: DeployConfig = { connections: { dev: { adapter: "route-ci" } }, environments: [{ id: "test" }] };

  test("deployed + 合法 publish → 透传给 advance 的第四参（一次完成：落盘+触发）", async () => {
    const r = await post(CFGA, { id: "T-1", to: "deployed", confirm: true, environment: "test", publish: PUB });
    expect(r.status).toBe(200);
    expect(calls[0]).toMatchObject({ id: "T-1", to: "deployed", confirm: true, opts: { environment: "test", publish: PUB } });
  });

  test("非法 publish（连接未定义）→ 400 且 advance 不被调用（不落盘不推进）", async () => {
    const r = await post(CFGA, { id: "T-2", to: "deployed", confirm: true, publish: { connection: "ghost", target: "job" } });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/ghost 未在部署配置里定义/);
    expect(calls.length).toBe(0);
  });

  test("publish 非 deployed 阶段 → 400（防静默丢弃）；publish 非对象 → 400", async () => {
    const r1 = await post(CFGA, { id: "T-3", to: "done", confirm: true, publish: PUB });
    expect(r1.status).toBe(400);
    expect(r1.body.error).toMatch(/只在推进到 deployed/);
    const r2 = await post(CFGA, { id: "T-4", to: "deployed", confirm: true, publish: "job-a" });
    expect(r2.status).toBe(400);
    expect(calls.length).toBe(0);
  });

  test("无 publish = 现状（opts 不带 publish 键，既有环境透传行为不变）", async () => {
    const r = await post(CFGA, { id: "T-5", to: "deployed", confirm: true, environment: "test" });
    expect(r.status).toBe(200);
    expect(calls[0].opts).toEqual({ environment: "test" });
    const r2 = await post(CFGA, { id: "T-6", to: "deployed", confirm: true });
    expect(calls[0].opts).toBeUndefined();
  });
});
