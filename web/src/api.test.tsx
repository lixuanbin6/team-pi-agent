// api.test.tsx — TEAM-DEPLOY A1：HTTP 通道鉴权行为
// ① 有 token → 请求带 Authorization: Bearer ② 401 → 派发 pi:unauthorized 全局事件 ③ 非 401 错误照旧抛出
// ④ DELETE 显式 method + body 通道 ⑤ 无 token 不加头（TEAM_PI_AUTH=off 单人模式零变化）
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { api, authHeaders } from "./api";
import { useAuth, UNAUTHORIZED_EVENT } from "./stores/auth";

function stubFetch(status: number, body: unknown) {
  const f = vi.fn(async (url?: string, init?: RequestInit) => new Response(JSON.stringify(body), { status }));
  return f as typeof f & { mock: { calls: [string, RequestInit][] } };
}

beforeEach(() => {
  localStorage.clear();
  useAuth.setState({ operator: "", authRequired: false });
});
afterEach(() => vi.unstubAllGlobals());

describe("api()（A1 鉴权通道）", () => {
  test("localStorage 有 token → GET/POST 都带 Authorization: Bearer", async () => {
    useAuth.getState().login("lixb", "tok-abc");
    const f = stubFetch(200, { ok: true });
    vi.stubGlobal("fetch", f);
    await api("/state");
    await api("/pin", { id: "X" });
    const [g, p] = f.mock.calls;
    expect((g[1].headers as Record<string, string>).authorization).toBe("Bearer tok-abc");
    expect((p[1].headers as Record<string, string>).authorization).toBe("Bearer tok-abc");
    expect((p[1].headers as Record<string, string>)["content-type"]).toBe("application/json");
    expect(p[1].body).toBe(JSON.stringify({ id: "X" }));
  });

  test("无 token → 不加 Authorization 头（鉴权 off 时行为零变化）", async () => {
    const f = stubFetch(200, { ok: true });
    vi.stubGlobal("fetch", f);
    await api("/state");
    expect((f.mock.calls[0][1].headers as Record<string, string>).authorization).toBeUndefined();
    expect(authHeaders()).toEqual({});
  });

  test("401 → 派发 UNAUTHORIZED_EVENT（App 监听切登录页）", async () => {
    useAuth.getState().login("lixb", "expired");
    vi.stubGlobal("fetch", stubFetch(401, { error: "未认证" }));
    const fired = vi.fn();
    window.addEventListener(UNAUTHORIZED_EVENT, fired);
    await expect(api("/state")).rejects.toThrow("未认证");
    await vi.waitFor(() => expect(fired).toHaveBeenCalledTimes(1));
    window.removeEventListener(UNAUTHORIZED_EVENT, fired);
    expect(useAuth.getState().authRequired).toBe(false); // 拦截只发事件，状态由 App 统一置位
  });

  test("DELETE + body（/mcp/servers 表单删除通道）", async () => {
    const f = stubFetch(200, { ok: true });
    vi.stubGlobal("fetch", f);
    await api("/mcp/servers", { name: "dbx" }, { method: "DELETE" });
    const [call] = f.mock.calls;
    expect(call[1].method).toBe("DELETE");
    expect(call[1].body).toBe(JSON.stringify({ name: "dbx" }));
  });

  test("非 2xx 错误携带完整响应载荷（body：知识库索引 409 冲突提示需要 current/diff）", async () => {
    const payload = { error: "索引已被其他修改更新，请重新加载后再保存", currentHash: "h9", current: "disk", diff: { added: 1, removed: 0 } };
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload), { status: 409 }))));
    const err: any = await api("/knowledge/index", { content: "x", hash: "y" }, { method: "PUT" }).catch((e) => e);
    expect(err.status).toBe(409);
    expect(err.message).toBe(payload.error);
    expect(err.body).toEqual(payload);
  });
});
