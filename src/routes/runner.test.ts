// runner.test.ts — 模式 C H1：runner 三端点（注册/心跳/清单）+ kernel 闸豁免口径
// hub 函数经 deps 注入替身（不落真实 runners.json）；豁免断言覆盖 auth.isExemptPath 的 runner 心跳特例。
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

  test("kernel 闸豁免口径：POST /runner/heartbeat 免 operator 鉴权（runner token 自证），GET /runners 不免", () => {
    expect(isExemptPath("/runner/heartbeat", "POST")).toBe(true);
    expect(isExemptPath("/runner/heartbeat", "GET")).toBe(false);
    expect(isExemptPath("/runner/register", "POST")).toBe(false); // operator Bearer 同权（全局闸）
    expect(isExemptPath("/runners", "GET")).toBe(false);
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
