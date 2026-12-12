// deploy-api.test.ts — G-1 部署编排的 HTTP 契约（路由层替身单测，不启服务）
// 覆盖：发布配置查询（看板据此决定弹不弹环境选择）、单票发布状态查询（404/事件史）、
//       /advance 携带部署环境的透传与「非法环境挡在状态变更之前」。
import { describe, expect, test, afterAll, beforeEach } from "bun:test";
import { deployRoutes } from "./routes/deploy";
import { ticketsRoutes, type TicketDeps } from "./routes/tickets";
import { withRouteParam } from "./routes/types";
import { loadState, saveState } from "./core/tickets";
import type { DeployConfig } from "./core/deploy/config";

const SUFX = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const ids: string[] = [];
const mkTicket = (extra: Record<string, unknown> = {}): string => {
  const id = `DPLAPI-${ids.length}-${SUFX}`;
  ids.push(id);
  const s = loadState();
  s.tickets[id] = { id, stage: "deployed", updatedAt: new Date().toISOString(), project: "proj-x", ...extra } as any;
  saveState(s);
  return id;
};

const CFG: DeployConfig = {
  adapter: "ci-x",
  environments: [{ id: "prestg", label: "测试环境" }, { id: "prestg2", label: "测试环境2" }],
  targets: { "proj-x": { target: "job-1" } },
};

beforeEach(() => { /* 各用例自备配置，无需清理 */ });
afterAll(() => {
  const s = loadState();
  for (const id of ids) delete s.tickets[id];
  saveState(s);
});

const get = (table: Record<string, any>, key: string, path: string, params: Record<string, string> = {}) => {
  let req = new Request(`http://kernel.test${path}`, { method: "GET" });
  for (const [k, v] of Object.entries(params)) req = withRouteParam(req, k, v);
  return table[key](req);
};

describe("GET /deploy/config（看板/弹窗的环境选项来源）", () => {
  test("未配置 adapter → enabled:false（看板不弹环境选择，也不发触发请求）", async () => {
    const table = deployRoutes({ config: () => null });
    expect(await (await table["GET /deploy/config"]!(new Request("http://x/deploy/config"))).json())
      .toEqual({ enabled: false, adapter: null, registered: false, environments: [] });
  });

  test("配置了 adapter + 环境清单 → 原样透出（label 给人看、id 给后端用）", async () => {
    const table = deployRoutes({ config: () => CFG });
    const body: any = await (await table["GET /deploy/config"]!(new Request("http://x/deploy/config"))).json();
    expect(body.enabled).toBe(true);
    expect(body.adapter).toBe("ci-x");
    expect(body.environments).toEqual([{ id: "prestg", label: "测试环境" }, { id: "prestg2", label: "测试环境2" }]);
    // registered 反映注册表真实状态（配置写了但实现没装 → 看板可提示，不是静默假运行）
    expect(typeof body.registered).toBe("boolean");
  });
});

describe("GET /deploy/:ticketId（单票发布状态 + 事件史）", () => {
  test("返回最近一次发布摘要、发布事件、running 标记与完整时间线", async () => {
    const id = mkTicket({
      events: [
        { type: "stage", at: "2026-12-12T10:00:00.000Z", detail: "testing → deployed（人工确认）" },
        { type: "deploy", at: "2026-12-12T10:00:01.000Z", detail: "已触发发布：adapter=x deployId=j#1 环境=prestg", adapter: "x", deployId: "j#1", environment: "prestg", state: "running" },
        { type: "deploy-done", at: "2026-12-12T10:04:00.000Z", detail: "发布成功", state: "success" },
      ],
      deploy: { at: "2026-12-12T10:04:00.000Z", state: "success", adapter: "x", deployId: "j#1", environment: "prestg", detail: "发布成功" },
    });
    const table = deployRoutes({ config: () => CFG });
    const body: any = await (await get(table, "GET /deploy/:ticketId", `/deploy/${id}`, { ticketId: id })).json();
    expect(body.ticketId).toBe(id);
    expect(body.stage).toBe("deployed");
    expect(body.adapter).toBe("x");
    expect(body.deploy).toMatchObject({ state: "success", deployId: "j#1" });
    expect(body.events.map((e: any) => e.type)).toEqual(["deploy", "deploy-done"]); // 只出发布相关（看板徽标详情）
    expect(body.timeline.length).toBe(3); // 完整时间线含 stage
    expect(body.running).toBe(false);
  });

  test("未知工单 → 404（不返回空壳，避免看板把「票没了」当成「没发布」）", async () => {
    const table = deployRoutes({ config: () => CFG });
    const res = await get(table, "GET /deploy/:ticketId", "/deploy/NOPE", { ticketId: "NOPE" });
    expect(res.status).toBe(404);
  });

  test("没有发布记录的工单 → deploy:null、events:[]（而不是 404：票存在但还没发过）", async () => {
    const id = mkTicket();
    const table = deployRoutes({ config: () => CFG });
    const body: any = await (await get(table, "GET /deploy/:ticketId", `/deploy/${id}`, { ticketId: id })).json();
    expect(body.deploy).toBeNull();
    expect(body.events).toEqual([]);
  });
});

describe("POST /advance：部署环境随 confirm 流上送（不新增触发 API）", () => {
  const calls: any[] = [];
  const deps = (cfg: DeployConfig | null): TicketDeps => ({
    sessions: new Map(), busyTickets: new Set(), lastReplyOf: new Map(), lastErrorOf: new Map(),
    pendingQueue: () => [], removeQueued: () => {}, clearQueued: () => {}, pauseQueue: () => {}, resumeQueue: () => {},
    drainQueue: () => {}, watchStop: () => {}, markAborted: () => {}, disposeSession: () => {},
    advance: async (id: string, to: any, confirm?: boolean, opts?: { environment?: string }) => { calls.push({ id, to, confirm, opts }); return { id, stage: to }; },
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

  test("deployed + 合法环境 → 环境透传给 advance 的第四参（人选的部署环境一路到编排层）", async () => {
    const r = await post(CFG, { id: "T-1", to: "deployed", confirm: true, environment: "prestg" });
    expect(r.status).toBe(200);
    expect(calls[0]).toMatchObject({ id: "T-1", to: "deployed", confirm: true, opts: { environment: "prestg" } });
  });

  test("deployed + 未知环境 → 400 且**不调 advance**（非法参数挡在状态变更之前）", async () => {
    const r = await post(CFG, { id: "T-2", to: "deployed", confirm: true, environment: "prod-typo" });
    expect(r.status).toBe(400);
    expect((r.body as any).error).toContain("未知部署环境");
    expect(calls).toEqual([]);
  });

  test("不带环境（未配置 adapter 的团队）→ 照旧调 advance，opts 为 undefined（现状不变）", async () => {
    const r = await post(null, { id: "T-3", to: "deployed", confirm: true });
    expect(r.status).toBe(200);
    expect(calls[0].opts).toBeUndefined();
  });

  test("非字符串环境 → 400（前端拼错类型不该让发布参数变成 [object Object]）", async () => {
    const r = await post(CFG, { id: "T-4", to: "deployed", confirm: true, environment: { id: "prestg" } });
    expect(r.status).toBe(400);
    expect(calls).toEqual([]);
  });

  test("非 deployed 阶段带环境：不校验、不拦截（环境只在发布闸门有意义）", async () => {
    const r = await post(CFG, { id: "T-5", to: "developing", environment: "whatever" });
    expect(r.status).toBe(200);
    expect(calls[0]).toMatchObject({ to: "developing", opts: { environment: "whatever" } });
  });
});
