// admin-memory-search.test.ts — §1 审查修复回归：UI 人工检索（POST /memory/search）不算召回
// 防线：路由层传 record:false（与 meta.ts 健康探测同口径）——否则「越搜→权重越高」自增强污染评分。
import { describe, expect, test, afterAll } from "bun:test";
import { rmSync } from "node:fs";
import { adminRoutes, type AdminDeps } from "./admin";
import { MEMORY_HITS_FILE, memoryHitsOf } from "../core/memory-hits";
import type { MemCfg } from "../memory";

// 最小 mem0 mock：固定返回一条 id=sr-1（其余端点用不到）
const server = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const u = new URL(req.url);
    if (req.method === "POST" && u.pathname === "/search") {
      return Response.json({ results: [{ id: "sr-1", memory: "Oracle 分页用 FETCH NEXT", score: 0.9 }] });
    }
    return new Response("not found", { status: 404 });
  },
});
const mc: MemCfg = { url: `http://127.0.0.1:${server.port}`, enabled: true, scope: "demo" };
const deps: AdminDeps = {
  currentWorkspace: () => "demo", setCurrentWorkspace: () => {}, workspaceFile: () => "",
  reloadSessions: () => 0,
  testMcp: async () => ({ ok: true, message: "" }),
  refreshProviderModelsAndReload: async () => ({ endpoint: "", models: [] }),
  runTask: async () => ({}),
  memCfgCurrent: () => mc,
  disposeSessionsOfRole: () => 0, disposeSessionsOfRoles: () => 0,
};
const search = adminRoutes(deps)["POST /memory/search"]!;
const req = () => new Request("http://local/memory/search", { method: "POST", body: JSON.stringify({ query: "分页", limit: 5 }) });

afterAll(() => { rmSync(MEMORY_HITS_FILE, { force: true }); server.stop(true); });

describe("POST /memory/search：UI 人工检索不记召回", () => {
  test("检索成功返回命中；同一 id 反复搜索，sidecar 计数始终为 0（不存在越搜越重）", async () => {
    const res = await search(req());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hits.map((h: any) => h.id)).toEqual(["sr-1"]); // 命中正常透传（形状不变，无 hits 字段）
    expect(memoryHitsOf("sr-1")).toBeNull(); // 一次检索后无计数
    await search(req()); await search(req()); // 再搜两次
    expect(memoryHitsOf("sr-1")).toBeNull(); // 计数仍为 0：人工检索不进权重
  });
});
