// runner.test.ts — 模式 C：runner 五端点（注册/心跳/清单 + H2 poll 分发/result 回填）+ kernel 闸豁免口径
// hub 函数经 deps 注入替身（不落真实 runners.json/内存队列）；豁免断言覆盖 auth.isExemptPath 的 runner 自证特例。
import { describe, expect, test } from "bun:test";
import { runnerRoutes } from "./runner";
import { isExemptPath } from "../core/auth";
import type { RunnerInfo } from "../core/runner-hub";

const URL_BASE = "http://localhost";

describe("POST /runner/register", () => {
  const routes = runnerRoutes({ register: (name: string, capabilities: string[]) => {
    if (!name || name === "bad name") throw new Error("非法 runner 名（仅限字母数字-_，1-32 位，字母数字开头）");
    return { runnerId: "r-abc12345", token: "t".repeat(48) };
  } });

  test("合法注册 → 200 {runnerId, token}；缺 capabilities 也照传（空数组，校验在 hub 层）", async () => {
    const res = await routes["POST /runner/register"](new Request(`${URL_BASE}/runner/register`, { method: "POST", body: JSON.stringify({ name: "lixb-mbp", capabilities: ["bash"], nets: ["10.9.0.0/16"] }) })) as Response;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.runnerId).toBe("r-abc12345");
    expect(body.token).toHaveLength(48);
    const empty = await (await routes["POST /runner/register"](new Request(URL_BASE, { method: "POST", body: JSON.stringify({ name: "caps-optional" }) })) as Response).json();
    expect(empty.runnerId).toBe("r-abc12345");
  });

  test("非法名 → 400 {error}（hub 抛错转结构化响应）", async () => {
    const res = await routes["POST /runner/register"](new Request(URL_BASE, { method: "POST", body: JSON.stringify({ name: "bad name", capabilities: [] }) })) as Response;
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("非法 runner 名");
  });

  test("坏 JSON body → 按 {} 处理走 hub 校验（400），不 500", async () => {
    const res = await routes["POST /runner/register"](new Request(URL_BASE, { method: "POST", body: "{ broken" })) as Response;
    expect(res.status).toBe(400);
  });
});

describe("POST /runner/heartbeat", () => {
  const routes = runnerRoutes({ heartbeat: (id: string, token: string) =>
    (id === "r-ok" && token === "good-token")
      ? { ok: true as const, intervalMs: 30000 }
      : { ok: false as const, error: "runner 未注册或 token 不匹配（重新 register 换取新 token）" } });

  test("id + Bearer runner token → 200 {ok, intervalMs:30000}", async () => {
    const res = await routes["POST /runner/heartbeat"](new Request(URL_BASE, { method: "POST", headers: { authorization: "Bearer good-token" }, body: JSON.stringify({ runnerId: "r-ok" }) })) as Response;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, intervalMs: 30000 });
  });

  test("错 token / 缺 header / 未知 id → 401 {ok:false,error}", async () => {
    const r1 = await routes["POST /runner/heartbeat"](new Request(URL_BASE, { method: "POST", headers: { authorization: "Bearer wrong" }, body: JSON.stringify({ runnerId: "r-ok" }) })) as Response;
    expect(r1.status).toBe(401);
    const r2 = await routes["POST /runner/heartbeat"](new Request(URL_BASE, { method: "POST", body: JSON.stringify({ runnerId: "r-ok" }) })) as Response;
    expect(r2.status).toBe(401);
    const r3 = await routes["POST /runner/heartbeat"](new Request(URL_BASE, { method: "POST", headers: { authorization: "Bearer good-token" }, body: JSON.stringify({ runnerId: "r-other" }) })) as Response;
    expect(r3.status).toBe(401);
    expect((await r3.json()).error).toContain("未注册或 token 不匹配");
  });

  test("kernel 闸豁免口径：register/heartbeat/poll/result POST 免 operator 鉴权（runner token 自证），runners 清单不免", () => {
    expect(isExemptPath("/runner/register", "POST")).toBe(true); // 模式 C H2：首次注册公开语义（route 内校验 name 合法性），配 rate limit
    expect(isExemptPath("/runner/register", "GET")).toBe(false);
    expect(isExemptPath("/runner/heartbeat", "POST")).toBe(true);
    expect(isExemptPath("/runner/heartbeat", "GET")).toBe(false);
    expect(isExemptPath("/runner/poll", "POST")).toBe(true); // 模式 C H2：poll 即心跳，同口径豁免
    expect(isExemptPath("/runner/poll", "GET")).toBe(false);
    expect(isExemptPath("/runner/result", "POST")).toBe(true); // 模式 C H2：回填同口径豁免
    expect(isExemptPath("/runner/result", "GET")).toBe(false);
    expect(isExemptPath("/runners", "GET")).toBe(false); // 看板清单仍走 operator 闸
  });
});

describe("POST /runner/poll（H2 分发）", () => {
  const routes = runnerRoutes({ poll: (id: string, token: string) =>
    (id === "r-ok" && token === "good-token")
      ? { ok: true as const, intervalMs: 30000, calls: [{ callId: "c-1", tool: "bash", args: { command: "ls" } }] }
      : { ok: false as const, error: "runner 未注册或 token 不匹配（重新 register 换取新 token）" } });

  test("id + Bearer → 200 {ok, intervalMs, calls[]}（runner token 自证，非 operator token）", async () => {
    const res = await routes["POST /runner/poll"](new Request(URL_BASE, { method: "POST", headers: { authorization: "Bearer good-token" }, body: JSON.stringify({ runnerId: "r-ok" }) })) as Response;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, intervalMs: 30000, calls: [{ callId: "c-1", tool: "bash", args: { command: "ls" } }] });
  });

  test("错 token / 未知 id / 缺 header → 401 {ok:false,error}", async () => {
    const r1 = await routes["POST /runner/poll"](new Request(URL_BASE, { method: "POST", headers: { authorization: "Bearer bad" }, body: JSON.stringify({ runnerId: "r-ok" }) })) as Response;
    const r2 = await routes["POST /runner/poll"](new Request(URL_BASE, { method: "POST", body: JSON.stringify({ runnerId: "r-ok" }) })) as Response;
    const r3 = await routes["POST /runner/poll"](new Request(URL_BASE, { method: "POST", headers: { authorization: "Bearer good-token" }, body: JSON.stringify({ runnerId: "r-nope" }) })) as Response;
    expect(r1.status).toBe(401);
    expect(r2.status).toBe(401);
    expect(r3.status).toBe(401);
    expect((await r3.json()).error).toContain("未注册或 token 不匹配");
  });
});

describe("POST /runner/result（H2 回填）", () => {
  const seen: unknown[] = [];
  const routes = runnerRoutes({ result: (id: string, token: string, callId: string, result) => {
    seen.push({ id, token, callId, result });
    if (token !== "good-token") return { ok: false as const, error: "runner 未注册或 token 不匹配", status: 401 as const };
    if (callId === "c-unknown") return { ok: false as const, error: "未知 callId", status: 404 as const };
    if (id === "r-wrong-owner") return { ok: false as const, error: "callId 不属于该 runner", status: 403 as const };
    return { ok: true as const };
  } });

  test("完整回传体 → 200 {ok:true}；ok/result/error/truncated 原样透传 hub", async () => {
    const res = await routes["POST /runner/result"](new Request(URL_BASE, { method: "POST", headers: { authorization: "Bearer good-token" }, body: JSON.stringify({ runnerId: "r-ok", callId: "c-1", ok: true, result: "文件内容", truncated: false }) })) as Response;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(seen.at(-1)).toMatchObject({ id: "r-ok", callId: "c-1", result: { ok: true, result: "文件内容" } });
  });

  test("执行失败回传（ok:false + error）也 200——中心 resolve 而非 reject", async () => {
    const res = await routes["POST /runner/result"](new Request(URL_BASE, { method: "POST", headers: { authorization: "Bearer good-token" }, body: JSON.stringify({ runnerId: "r-ok", callId: "c-2", ok: false, error: "用户拒绝执行" }) })) as Response;
    expect(res.status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ result: { ok: false, error: "用户拒绝执行" } });
  });

  test("缺 callId → 400；错 token → 401；未知 callId → 404；租约归属不符 → 403", async () => {
    const r0 = await routes["POST /runner/result"](new Request(URL_BASE, { method: "POST", headers: { authorization: "Bearer good-token" }, body: JSON.stringify({ runnerId: "r-ok" }) })) as Response;
    expect(r0.status).toBe(400);
    const r1 = await routes["POST /runner/result"](new Request(URL_BASE, { method: "POST", headers: { authorization: "Bearer bad" }, body: JSON.stringify({ runnerId: "r-ok", callId: "c-1", ok: true }) })) as Response;
    expect(r1.status).toBe(401);
    const r2 = await routes["POST /runner/result"](new Request(URL_BASE, { method: "POST", headers: { authorization: "Bearer good-token" }, body: JSON.stringify({ runnerId: "r-ok", callId: "c-unknown", ok: true }) })) as Response;
    expect(r2.status).toBe(404);
    const r3 = await routes["POST /runner/result"](new Request(URL_BASE, { method: "POST", headers: { authorization: "Bearer good-token" }, body: JSON.stringify({ runnerId: "r-wrong-owner", callId: "c-1", ok: true }) })) as Response;
    expect(r3.status).toBe(403);
  });
});

describe("GET /runners（看板）", () => {
  const list: Omit<RunnerInfo, "token">[] = [
    { id: "r-1", name: "lixb-mbp", capabilities: ["bash", "read"], nets: ["10.9.0.0/16"], lastSeen: 1_767_225_600_000, online: true },
    { id: "r-2", name: "guest-laptop", capabilities: [], lastSeen: 1_767_225_000_000, online: false },
  ];
  const routes = runnerRoutes({ list: () => list });

  test("返回 {count, onlineCount, list}；list 脱敏无 token", async () => {
    const res = await routes["GET /runners"](new Request(`${URL_BASE}/runners`)) as Response;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(2);
    expect(body.onlineCount).toBe(1);
    expect(body.list).toHaveLength(2);
    expect(body.list[0]).toMatchObject({ name: "lixb-mbp", online: true, capabilities: ["bash", "read"], nets: ["10.9.0.0/16"] });
    for (const r of body.list) expect(r.token).toBeUndefined();
  });
});

// ── 公开分发端点（换机自助接入）──
describe("GET /runner/download/agent.ts + /runner/setup.sh", () => {
  const routes = runnerRoutes();

  test("download/agent.ts → 200 text/plain，内容含 spawnSync（真实源码头）", async () => {
    const r = await routes["GET /runner/download/agent.ts"](new Request("http://localhost/runner/download/agent.ts")) as Response;
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/plain");
    const body = await r.text();
    expect(body).toContain("spawnSync");
    expect(body.length).toBeGreaterThan(1000);
  });

  test("setup.sh → 200 shellscript，注入请求方 host 为 center，含启动指引与下载路径", async () => {
    const r = await routes["GET /runner/setup.sh"](new Request("http://10.0.0.5:9800/runner/setup.sh")) as Response;
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("shellscript");
    const body = await r.text();
    expect(body).toContain("CENTER=\"http://10.0.0.5:9800\"");
    expect(body).toContain("$CENTER/runner/download/agent.ts");
    expect(body).toContain("TOKEN");
  });
});

describe("GET /runner/setup.sh（一条命令一条龙）", () => {
  const routes = runnerRoutes();

  test("setup.sh → 200 shellscript，center 注入 + LaunchAgent/systemd 常驻 + config.json 写入", async () => {
    const r = await routes["GET /runner/setup.sh"](new Request("http://10.0.0.5:9800/runner/setup.sh")) as Response;
    expect(r.status).toBe(200);
    const body = await r.text();
    expect(body).toContain("net.meiguanjia.pi-runner.plist"); // macOS LaunchAgent
    expect(body).toContain("systemctl --user enable --now pi-runner"); // Linux systemd
    expect(body).toContain("config.json"); // 免配启动的凭据落盘
    expect(body).toContain("launchctl load");
  });
});
