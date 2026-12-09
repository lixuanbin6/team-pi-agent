// routes/plugins.test.ts — G7 路由装配：安装登记 mcp[]（注入 workspace 文件）/授权标脏/卸载全工作区清理/
// 动态参数路由（GET /mcp/servers/:name/tools 经 withRouteParam）/MCP 表单路由。
import { describe, expect, test, afterAll, beforeEach } from "bun:test";
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pluginsRoutes, mcpServerToolsRoute } from "./plugins";
import { withRouteParam } from "./types";
import { WF_ROOT } from "../core/paths";
import { loadManifest, uninstallPlugin, MANIFEST_FILE, DYN_DIR } from "../core/plugins";
import { listMcp } from "../mcp-config";

const WS_FILE = join(WF_ROOT, "projects", "g7route-ws", "workspace.json");
const srcDir = join(WF_ROOT, "plugin-fixtures", "route-plugin");
let disposedCalls: { roles: string[]; opts?: { skipStreaming?: boolean } }[] = [];
const deps = {
  disposeSessionsOfRoles: (roles: string[], opts?: { skipStreaming?: boolean }) => { disposedCalls.push({ roles, opts }); return roles.length; },
  workspaceFile: () => WS_FILE,
};

const jsonReq = (method: string, path: string, body?: unknown): Request =>
  new Request(`http://x${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });

beforeEach(() => {
  mkdirSync(join(WF_ROOT, "projects", "g7route-ws"), { recursive: true });
  if (!existsSync(WS_FILE)) writeFileSync(WS_FILE, JSON.stringify({ name: "g7route-ws", mcp: [] }));
  mkdirSync(srcDir, { recursive: true });
  if (!existsSync(join(srcDir, "extension.ts"))) writeFileSync(join(srcDir, "extension.ts"), `export default (pi) => pi.registerTool("route_tool");`);
  disposedCalls = [];
});

afterAll(() => {
  for (const name of ["route-plugin", "route-plugin2"]) { try { uninstallPlugin(name); } catch {} }
  try { rmSync(WS_FILE); } catch {}
  try { rmSync(MANIFEST_FILE); } catch {}
  try { rmSync(DYN_DIR, { recursive: true, force: true }); } catch {}
  try { rmSync(join(WF_ROOT, "plugin-fixtures"), { recursive: true, force: true }); } catch {}
});

describe("pluginsRoutes：安装登记 → 授权标脏 → 卸载清理", () => {
  test("POST /plugins/install：manifest + 当前工作区 mcp[] 登记 plugin:<name>；响应带工具清单与影响面提示", async () => {
    const routes = pluginsRoutes(deps);
    const res = await routes["POST /plugins/install"](jsonReq("POST", "/plugins/install", { source: `path:${srcDir}` }));
    const out = await res.json();
    expect(out.ok).toBe(true);
    expect(out.plugin.tools).toContain("route_tool");
    expect(out.plugin.grantedRoles).toEqual([]); // 默认不授权
    expect(out.note).toContain("不授权");
    const mcpEntry = listMcp(WS_FILE).find((x) => x.name === "plugin:route-plugin");
    expect(mcpEntry?.path).toBe("extensions-dynamic/route-plugin/extension.ts");
    expect(mcpEntry?.enabled).toBe(true);
    // GET /plugins 清单
    const list = await (routes["GET /plugins"](jsonReq("GET", "/plugins")) as any).json();
    const hit = list.plugins.find((p: any) => p.name === "route-plugin");
    expect(hit.connector).toBe("plugin:route-plugin");
    expect(hit.effectiveRoles).toEqual([]);
  });
  test("POST /plugins/authorize：grantedRoles + 角色白名单合入 + 受影响会话标脏（disposeSessionsOfRoles 被调）", async () => {
    const routes = pluginsRoutes(deps);
    const res = await routes["POST /plugins/authorize"](jsonReq("POST", "/plugins/authorize", { name: "route-plugin", roles: ["explorer"] }));
    const out = await res.json();
    expect(out.ok).toBe(true);
    expect(out.plugin.grantedRoles).toEqual(["explorer"]);
    expect(disposedCalls.some((c) => c.roles.includes("explorer") && c.opts?.skipStreaming)).toBe(true);
    // 全量角色不存在 → 404
    const res2 = await routes["POST /plugins/authorize"](jsonReq("POST", "/plugins/authorize", { name: "route-plugin", roles: ["ghost"] }));
    expect(res2.status).toBe(404);
  });
  test("POST /plugins/uninstall：confirm 闸 + mcp[] 全工作区摘除 + 标脏", async () => {
    const routes = pluginsRoutes(deps);
    const noConfirm = await routes["POST /plugins/uninstall"](jsonReq("POST", "/plugins/uninstall", { name: "route-plugin" }));
    expect(noConfirm.status).toBe(400);
    const res = await routes["POST /plugins/uninstall"](jsonReq("POST", "/plugins/uninstall", { name: "route-plugin", confirm: true }));
    const out = await res.json();
    expect(out.ok).toBe(true);
    expect(listMcp(WS_FILE).some((x) => x.name === "plugin:route-plugin")).toBe(false);
    expect(loadManifest().plugins.some((p) => p.name === "route-plugin")).toBe(false);
    expect(disposedCalls.some((c) => c.roles.includes("explorer"))).toBe(true); // 工具白名单里还有它的角色被标脏
    expect(existsSync(join(DYN_DIR, "route-plugin"))).toBe(false);
  });
  test("未知插件 404；upgrade 未知 404", async () => {
    const routes = pluginsRoutes(deps);
    expect((await routes["POST /plugins/uninstall"](jsonReq("POST", "/plugins/uninstall", { name: "ghost", confirm: true }))).status).toBe(404);
    expect((await routes["POST /plugins/upgrade"](jsonReq("POST", "/plugins/upgrade", { name: "ghost" }))).status).toBe(404);
  });
});

describe("MCP 表单路由 + 动态参数路由（GET /mcp/servers/:name/tools）", () => {
  test("POST/GET/DELETE /mcp/servers（workspaceFile 注入；env 脱敏下发）", async () => {
    const routes = pluginsRoutes(deps);
    const up = await routes["POST /mcp/servers"](jsonReq("POST", "/mcp/servers", { name: "form-srv", testUrl: "https://mcp.form/mcp", envValues: { TOKEN: "sk-live-4321" } }));
    expect((await up.json()).connector.envValues.TOKEN).toBe("***4321");
    const list = await (routes["GET /mcp/servers"](jsonReq("GET", "/mcp/servers")) as any).json();
    expect(list.servers.find((x: any) => x.name === "form-srv").envValues.TOKEN).toBe("***4321");
    const del = await routes["DELETE /mcp/servers"](jsonReq("DELETE", "/mcp/servers", { name: "form-srv" }));
    expect((await del.json()).ok).toBe(true);
    expect(listMcp(WS_FILE).some((x) => x.name === "form-srv")).toBe(false);
    const miss = await routes["DELETE /mcp/servers"](jsonReq("DELETE", "/mcp/servers", { name: "form-srv" }));
    expect(miss.status).toBe(404);
  });
  test("mcpServerToolsRoute：name 经 withRouteParam 传入；未知 name 404；tools/list 走探测", async () => {
    const toolsRoute = mcpServerToolsRoute(deps);
    const noName = await toolsRoute(new Request("http://x/mcp/servers//tools"));
    expect(noName.status).toBe(400);
    const unknown = await toolsRoute(withRouteParam(new Request("http://x/mcp/servers/ghost/tools"), "name", "ghost"));
    expect(unknown.status).toBe(404);
    // 真连接器 + mock fetch
    upsertFixture();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_u: any, init: any) => {
      const body = JSON.parse(init.body);
      if (body.method === "initialize") return new Response(`data: ${JSON.stringify({ id: 1, result: {} })}\n\n`, { status: 200 });
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      return new Response(`data: ${JSON.stringify({ id: 2, result: { tools: [{ name: "probe_tool", description: "d" }] } })}\n\n`, { status: 200 });
    }) as any;
    try {
      const res = await toolsRoute(withRouteParam(new Request("http://x/mcp/servers/form-probe/tools"), "name", "form-probe"));
      const out = await res.json();
      expect(out.ok).toBe(true);
      expect(out.tools.map((t: any) => t.name)).toEqual(["probe_tool"]);
    } finally { globalThis.fetch = realFetch; }
  });
});

function upsertFixture(): void {
  const cfg = JSON.parse(readFileSync(WS_FILE, "utf8"));
  cfg.mcp = [...(cfg.mcp ?? []).filter((x: any) => x.name !== "form-probe"), { name: "form-probe", path: "", enabled: true, testUrl: "https://probe.example/mcp" }];
  writeFileSync(WS_FILE, JSON.stringify(cfg, null, 2));
}
