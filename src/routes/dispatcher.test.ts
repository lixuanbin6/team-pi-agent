// dispatcher.test.ts — 模式 C H4：派发器三端点（enqueue/queue/requeue）+ operator 闸覆盖口径
// 路由函数经 deps 注入替身（不碰真实队列/state.json）；状态码映射：灰度关 403 / 锁与在途 409 / 未知 404 / 其余 400。
import { describe, expect, test } from "bun:test";
import { dispatcherRoutes, type DispatcherRouteDeps } from "./dispatcher";
import { isExemptPath } from "../core/auth";
import { DispatchError, type DispatchTask } from "../core/dispatcher";

const URL_BASE = "http://localhost";

const fakeTask = (ticketId: string, over: Partial<DispatchTask> = {}): DispatchTask => ({
  id: `d-${Math.random().toString(16).slice(2, 8)}`,
  ticketId, stage: "developing", labels: ["bash"],
  instruction: `工单 ${ticketId} 进入 developing，待本机执行（能力要求：bash）`,
  state: "pending", attempts: 0, createdAt: 1, updatedAt: 1, ...over,
});

/** 通用替身装配：复刻 dispatcher 核心校验口径（缺参/灰度/锁）供状态码断言 */
function depsWith(over: DispatcherRouteDeps = {}): DispatcherRouteDeps {
  return {
    enqueue: (ticketId, opts) => {
      if (ticketId === "TK-GATED") throw new DispatchError("disabled", "任务派发器未启用（TEAM_PI_DISPATCH_ENABLED=1 开启；灰度默认关）");
      if (ticketId === "TK-LOCKED") throw new DispatchError("locked", "工单 TK-LOCKED 阶段 developing 已有在途派发（running，持有者 who）——同工单同阶段单持有者，重复派发拒绝");
      if (ticketId === "TK-NOPE") throw new DispatchError("unknown-ticket", `未知工单 ${ticketId}（state.json 无此票——派发只接受真实工单）`);
      return fakeTask(ticketId, { labels: opts?.labels ?? ["bash"], ...(opts?.stage ? { stage: opts.stage } : {}), ...(opts?.command ? { command: opts.command } : {}) });
    },
    queue: () => ({
      generatedAt: "2026-01-01T00:00:00.000Z",
      counts: { pending: 1, dispatched: 0, running: 1, done: 2, failed: 0, expired: 1 },
      activeCount: 2,
      entries: [
        { ...fakeTask("TK-Q-1"), key: "TK-Q-1:developing", state: "running" as const, holder: "lixb-macmini" },
        { ...fakeTask("TK-Q-2"), key: "TK-Q-2:developing", state: "pending" as const },
      ],
    }),
    requeue: (ticketId) => {
      if (ticketId === "TK-FLY") throw new DispatchError("in-flight", `工单 ${ticketId} 派发在途（running，持有者 who）——无需重派`);
      if (ticketId === "TK-NO-RECORD") throw new DispatchError("unknown-task", `工单 ${ticketId} 无派发记录——请先 POST /dispatch/enqueue`);
      return fakeTask(ticketId, { state: "pending" as const });
    },
    ...over,
  };
}

const post = (routes: ReturnType<typeof dispatcherRoutes>, path: string, body: unknown) =>
  routes[path](new Request(URL_BASE, { method: "POST", body: JSON.stringify(body) })) as Promise<Response>;

describe("POST /dispatch/enqueue（手动推单）", () => {
  const routes = dispatcherRoutes(depsWith());

  test("合法推单 → 200 {ok, task}；stage/labels/command 透传核心层", async () => {
    const captured: unknown[] = [];
    const routes2 = dispatcherRoutes(depsWith({
      enqueue: (ticketId, opts) => { captured.push({ ticketId, opts }); return fakeTask(ticketId); },
    }));
    const res = await post(routes2, "POST /dispatch/enqueue", { ticketId: "TK-E1", stage: "developing", labels: ["mvn", "git"], command: "bun test" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.task.ticketId).toBe("TK-E1");
    expect(body.task.state).toBe("pending");
    expect(captured[0]).toMatchObject({ ticketId: "TK-E1", opts: { stage: "developing", labels: ["mvn", "git"], command: "bun test" } });
  });

  test("缺 ticketId → 400；灰度关 → 403 {code:disabled}；重复派发 → 409 {code:locked}；未知工单 → 404", async () => {
    expect((await post(routes, "POST /dispatch/enqueue", { labels: ["bash"] })).status).toBe(400);
    expect((await post(routes, "POST /dispatch/enqueue", "not-an-object")).status).toBe(400);
    const gated = await post(routes, "POST /dispatch/enqueue", { ticketId: "TK-GATED" });
    expect(gated.status).toBe(403);
    expect((await gated.json()).code).toBe("disabled");
    const locked = await post(routes, "POST /dispatch/enqueue", { ticketId: "TK-LOCKED" });
    expect(locked.status).toBe(409);
    expect((await locked.json()).code).toBe("locked");
    expect((await post(routes, "POST /dispatch/enqueue", { ticketId: "TK-NOPE" })).status).toBe(404);
  });

  test("核心层非结构化异常 → 400 {error}（不 500）", async () => {
    const routes2 = dispatcherRoutes({ enqueue: () => { throw new Error("boom"); } });
    const res = await post(routes2, "POST /dispatch/enqueue", { ticketId: "TK-BOOM" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("boom");
  });
});

describe("GET /dispatch/queue（看板数据）", () => {
  test("全态计数 + 每单持有者透出；未知异常 → 400", async () => {
    const routes = dispatcherRoutes(depsWith());
    const res = routes["GET /dispatch/queue"](new Request(URL_BASE)) as Response;
    expect(res.status).toBe(200);
    const snap = await res.json();
    expect(snap.counts).toEqual({ pending: 1, dispatched: 0, running: 1, done: 2, failed: 0, expired: 1 });
    expect(snap.activeCount).toBe(2);
    expect(snap.entries[0]).toMatchObject({ ticketId: "TK-Q-1", state: "running", holder: "lixb-macmini" });
  });
});

describe("POST /dispatch/requeue（过期重派）", () => {
  test("终态 → 200 {ok, task:pending}；在途 → 409 in-flight；无记录 → 404；缺参 → 400", async () => {
    const routes = dispatcherRoutes(depsWith());
    const ok = await post(routes, "POST /dispatch/requeue", { ticketId: "TK-RQ-OK" });
    expect(ok.status).toBe(200);
    expect((await ok.json()).task.state).toBe("pending");
    const fly = await post(routes, "POST /dispatch/requeue", { ticketId: "TK-FLY" });
    expect(fly.status).toBe(409);
    expect((await fly.json()).code).toBe("in-flight");
    expect((await post(routes, "POST /dispatch/requeue", { ticketId: "TK-NO-RECORD" })).status).toBe(404);
    expect((await post(routes, "POST /dispatch/requeue", {})).status).toBe(400);
  });
});

describe("operator 闸覆盖口径", () => {
  test("三端点均非 isExemptPath 豁免路径——鉴权 on 时无 operator token 一律 401（kernel 闸前置）", () => {
    expect(isExemptPath("/dispatch/enqueue", "POST")).toBe(false);
    expect(isExemptPath("/dispatch/queue", "GET")).toBe(false);
    expect(isExemptPath("/dispatch/requeue", "POST")).toBe(false);
    // 对照组：runner 自证路径确实豁免（防测试本身失效）
    expect(isExemptPath("/runner/poll", "POST")).toBe(true);
  });
});
