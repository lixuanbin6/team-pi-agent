// ticket-kind-api.test.ts — G-2 缺陷修复快车道：建票（POST /pin）与工单元数据（POST /meta）的 kind=bug 校验 + 落盘。
// 路由层用注入 deps 的替身单测（不启 HTTP 服务）；setTicketMeta 用 kernel 真函数验证权威校验与落盘。
// state.json 走 preload 临时 WF_ROOT（见 scripts/test-preload.ts），随机工单号避让同进程其他测试，afterAll 清理。
import { describe, expect, test, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ticketsRoutes, type TicketDeps } from "./routes/tickets";
import { setTicketMeta } from "./kernel";
import { loadState, saveState, upsert } from "./core/tickets";

const SUFX = Date.now();
const ids: string[] = [];
const id = (tag: string) => {
  const v = `BUGK-${tag}-${SUFX}`;
  ids.push(v);
  return v;
};
const metaCalls: { id: string; patch: Record<string, unknown> }[] = [];

// 路由替身：只实现 /pin、/meta 会碰到的依赖；记录 setTicketMeta 调用供断言
const deps = (): TicketDeps => ({
  sessions: new Map(),
  busyTickets: new Set(),
  lastReplyOf: new Map(),
  lastErrorOf: new Map(),
  pendingQueue: () => [],
  removeQueued: () => {}, clearQueued: () => {}, pauseQueue: () => {}, resumeQueue: () => {},
  drainQueue: () => {}, watchStop: () => {}, markAborted: () => {}, disposeSession: () => {},
  advance: async () => ({}), runRole: async () => ({ reply: "" }), autoPairRelated: async () => [],
  emit: () => {},
  setTicketMeta: (tid, patch) => { metaCalls.push({ id: tid, patch: { ...patch } }); return { id: tid }; },
  currentWorkspace: () => "proj-fixture",
  workspaceFile: () => join(tmpdir(), "ws-fixture.json"),
}) as TicketDeps;

const call = async (routeKey: string, body: object) => {
  const table = ticketsRoutes(deps());
  const path = routeKey.split(" ")[1];
  const res = await table[routeKey](new Request(`http://kernel.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  return res;
};

afterAll(() => {
  // state.json 是同进程测试共享文件——只摘自己的键，不整文件删
  try {
    const s = loadState();
    for (const tid of ids) delete s.tickets[tid];
    saveState(s);
  } catch {}
});

describe("POST /pin：建票 kind 校验与落盘（G-2）", () => {
  test("kind=bug 建票通过校验，setTicketMeta 收到 {kind:'bug'}（picked 阶段落盘）", async () => {
    const wt = mkdtempSync(join(tmpdir(), "bugk-wt-")); // /pin 校验 worktree 路径必须存在
    const tid = id("pin");
    const res = await call("POST /pin", { id: tid, worktree: wt, kind: "bug" });
    expect(res.status).toBe(200);
    const hit = metaCalls.find((m) => m.id === tid);
    expect(hit?.patch.kind).toBe("bug");
  });
  test("kind 非法值拍 400（错误提示列全合法值），不建票不落 meta", async () => {
    const tid = id("pin-bad");
    const before = metaCalls.length;
    const res = await call("POST /pin", { id: tid, kind: "hotfix" });
    expect(res.status).toBe(400);
    const err = await res.json();
    expect(err.error).toContain("requirement|risk|bug");
    expect(err.error).toContain("hotfix");
    expect(metaCalls.length).toBe(before);
    expect(loadState().tickets[tid]).toBeUndefined();
  });
  test("不传 kind 建票照常（旧客户端行为不变，不触发 setTicketMeta kind 调用）", async () => {
    const wt = mkdtempSync(join(tmpdir(), "bugk-wt-"));
    const tid = id("pin-legacy");
    const res = await call("POST /pin", { id: tid, worktree: wt });
    expect(res.status).toBe(200);
    expect(metaCalls.find((m) => m.id === tid)).toBeUndefined();
  });
});

describe("POST /meta：工单类型改判校验（G-2）", () => {
  test("kind=bug 透传 setTicketMeta；非法值 400 且不触达 setTicketMeta", async () => {
    const tid = id("meta");
    upsert(tid); // /meta 不要求票预先存在，这里显式建避免歧义
    const before = metaCalls.length;
    const ok = await call("POST /meta", { id: tid, kind: "bug" });
    expect(ok.status).toBe(200);
    expect(metaCalls.slice(before).some((m) => m.id === tid && m.patch.kind === "bug")).toBe(true);

    const before2 = metaCalls.length;
    const bad = await call("POST /meta", { id: tid, kind: "story" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain("requirement|risk|bug");
    expect(metaCalls.length).toBe(before2);
  });
});

describe("setTicketMeta（kernel 权威校验）：kind=bug 落盘与拒绝语义", () => {
  test("picked 票 kind=bug 落盘为 'bug'；requirement 为缺省语义不落盘（向后兼容旧票）", () => {
    const t1 = setTicketMeta(id("k-bug"), { kind: "bug" });
    expect(t1.kind).toBe("bug");
    expect(loadState().tickets[t1.id]!.kind).toBe("bug");
    const t2 = setTicketMeta(id("k-req"), { kind: "requirement" });
    expect(t2.kind).toBeUndefined(); // 缺省语义不落盘（同 scale=full 风格）
    expect(loadState().tickets[t2.id]!.kind).toBeUndefined();
  });
  test("kind=risk 落盘不回归；非法值抛错且提示列全合法值；非 picked 阶段拒绝改判", () => {
    expect(setTicketMeta(id("k-risk"), { kind: "risk" }).kind).toBe("risk");
    expect(() => setTicketMeta(id("k-bad"), { kind: "defect" as never })).toThrow(/requirement\|risk\|bug/);
    const late = id("k-late");
    const s = loadState();
    s.tickets[late] = { id: late, stage: "developing", updatedAt: new Date().toISOString() };
    saveState(s);
    expect(() => setTicketMeta(late, { kind: "bug" })).toThrow(/picked/);
  });
});
