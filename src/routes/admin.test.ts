import { describe, expect, test } from "bun:test";
import { adminRoutes } from "./admin";

// ── POST /projects/browse（本机模式目录浏览，经 runner ls 中转）──
describe("POST /projects/browse", () => {
  const mkRoutes = (runners: any[], enqueue?: any) => adminRoutes({
    currentWorkspace: () => "default",
    setCurrentWorkspace: () => {},
    workspaceFile: () => "/tmp/ws.json",
    reloadSessions: () => 0,
    testMcp: async () => ({ ok: true, message: "" }),
    refreshProviderModelsAndReload: async () => ({ endpoint: "", models: [] }),
    deleteProvider: async () => ({ ok: true }),
  } as any);

  test("缺 runnerId → 400；runner 不在线/未注册 → 400", async () => {
    const routes = mkRoutes([]);
    const r1 = await routes["POST /projects/browse"](new Request("http://x", { method: "POST", body: JSON.stringify({}) })) as Response;
    expect(r1.status).toBe(400);
    const r2 = await routes["POST /projects/browse"](new Request("http://x", { method: "POST", body: JSON.stringify({ runnerId: "r-none" }) })) as Response;
    expect(r2.status).toBe(400);
  });
});
