// routes/plugins.test.ts — G7 路由装配：安装登记 mcp[]（注入 workspace 文件）/授权标脏/卸载全工作区清理/
// 动态参数路由（GET /mcp/servers/:name/tools 经 withRouteParam）/MCP 表单路由。
import { describe, expect, test, afterAll, beforeEach } from "bun:test";
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { pluginsRoutes, mcpServerToolsRoute } from "./plugins";
import { withRouteParam } from "./types";
import { WF_ROOT } from "../core/paths";
import { loadManifest, saveManifest, uninstallPlugin, setPluginConnectorInAllWorkspaces, MANIFEST_FILE, DYN_DIR } from "../core/plugins";
import { listMcp } from "../mcp-config";

const WS_FILE = join(WF_ROOT, "projects", "g7route-ws", "workspace.json");
const srcDir = join(WF_ROOT, "plugin-fixtures", "route-plugin");
// PC-2 #3 作用域夹具：独立临时根（防全量跑时写穿其它测试文件共享的 preload 工作区）
const SCOPE_ROOT = join(WF_ROOT, "route-scope-it");
const scopeFiles = {
  cur: join(SCOPE_ROOT, "projects", "scope-cur", "workspace.json"),
  other: join(SCOPE_ROOT, "projects", "scope-other", "workspace.json"),
  agent: join(SCOPE_ROOT, "agents", "scope-ag", "workspace.json"),
};
const scopeDeps = {
  disposeSessionsOfRoles: (roles: string[], opts?: { skipStreaming?: boolean }) => { disposedCalls.push({ roles, opts }); return roles.length; },
  workspaceFile: () => scopeFiles.cur,
  wfRoot: () => SCOPE_ROOT,
};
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
  for (const name of ["route-plugin", "route-plugin2", "route-plugin3", "route-plugin4"]) { try { uninstallPlugin(name); } catch {} }
  try { rmSync(WS_FILE); } catch {}
  try { rmSync(MANIFEST_FILE); } catch {}
  try { rmSync(DYN_DIR, { recursive: true, force: true }); } catch {}
  try { rmSync(join(WF_ROOT, "plugin-fixtures"), { recursive: true, force: true }); } catch {}
  try { rmSync(SCOPE_ROOT, { recursive: true, force: true }); } catch {}
});

describe("pluginsRoutes：安装登记 → 授权标脏 → 卸载清理", () => {
  test("POST /plugins/install：manifest + 当前工作区 mcp[] 登记 plugin:<name>；响应带工具清单与影响面提示（scope=workspace）", async () => {
    const routes = pluginsRoutes(deps);
    const res = await routes["POST /plugins/install"](jsonReq("POST", "/plugins/install", { source: `path:${srcDir}`, scope: "workspace" }));
    const out = await res.json();
    expect(out.ok).toBe(true);
    expect(out.plugin.tools).toContain("route_tool");
    expect(out.plugin.grantedRoles).toEqual([]); // 默认不授权
    expect(out.note).toContain("不授权");
    expect(out.plugin.scope).toBe("workspace");
    const mcpEntry = listMcp(WS_FILE).find((x) => x.name === "plugin:route-plugin");
    expect(mcpEntry?.path).toBe("extensions-dynamic/route-plugin/extension.ts");
    expect(mcpEntry?.enabled).toBe(true);
    // GET /plugins 清单
    const list = await (routes["GET /plugins"](jsonReq("GET", "/plugins")) as any).json();
    const hit = list.plugins.find((p: any) => p.name === "route-plugin");
    expect(hit.connector).toBe("plugin:route-plugin");
    expect(hit.effectiveRoles).toEqual([]);
    expect(hit.compat?.status).toBeDefined(); // PC-2 #2：兼容结论随清单下发
    expect(list.loadErrors).toBeDefined(); // PC-2 #1：加载错误面随清单下发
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

// ---------- PC-2 #3：安装作用域（默认全部工作区 / 仅当前 / 推广到全部） ----------
describe("pluginsRoutes：安装作用域 + 推广", () => {
  beforeEach(() => {
    for (const f of Object.values(scopeFiles)) {
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, JSON.stringify({ name: dirname(f).split(sep).pop(), mcp: [] }));
    }
    disposedCalls = [];
  });
  const readMcp = (f: string) => JSON.parse(readFileSync(f, "utf8")).mcp as { name: string; enabled: boolean }[];

  test("scope 缺省 = 全部工作区：projects+agents 全登记；scope=workspace 只登当前", async () => {
    const routes = pluginsRoutes(scopeDeps);
    // 缺省 → all
    const all = await (await routes["POST /plugins/install"](jsonReq("POST", "/plugins/install", { source: `path:${srcDir}`, name: "route-plugin" }))).json();
    expect(all.ok).toBe(true);
    expect(all.plugin.scope).toBe("all");
    for (const f of Object.values(scopeFiles)) expect(readMcp(f).some((x) => x.name === "plugin:route-plugin")).toBe(true);
    // scope=workspace → 只当前
    const only = await (await routes["POST /plugins/install"](jsonReq("POST", "/plugins/install", { source: `path:${srcDir}`, name: "route-plugin2", scope: "workspace" }))).json();
    expect(only.plugin.scope).toBe("workspace");
    expect(readMcp(scopeFiles.cur).some((x) => x.name === "plugin:route-plugin2")).toBe(true);
    expect(readMcp(scopeFiles.other).some((x) => x.name === "plugin:route-plugin2")).toBe(false);
    expect(readMcp(scopeFiles.agent).some((x) => x.name === "plugin:route-plugin2")).toBe(false);
    // scope 非法值 400
    expect((await routes["POST /plugins/install"](jsonReq("POST", "/plugins/install", { source: `path:${srcDir}`, name: "x", scope: "galaxy" }))).status).toBe(400);
  });
  test("POST /plugins/promote：单工作区条目推广到全部工作区 + manifest.scope=all", async () => {
    const routes = pluginsRoutes(scopeDeps);
    await routes["POST /plugins/install"](jsonReq("POST", "/plugins/install", { source: `path:${srcDir}`, name: "route-plugin2", scope: "workspace" }));
    const res = await routes["POST /plugins/promote"](jsonReq("POST", "/plugins/promote", { name: "route-plugin2" }));
    const out = await res.json();
    expect(out.ok).toBe(true);
    expect(out.scope).toBe("all");
    expect(out.updated).toBe(3); // 三个工作区文件都被登记
    for (const f of Object.values(scopeFiles)) expect(readMcp(f).some((x) => x.name === "plugin:route-plugin2")).toBe(true);
    expect(loadManifest().plugins.find((p) => p.name === "route-plugin2")!.scope).toBe("all");
    // 未知插件 404
    expect((await routes["POST /plugins/promote"](jsonReq("POST", "/plugins/promote", { name: "ghost" }))).status).toBe(404);
  });
  test("POST /plugins/enable：连败自动停用后恢复——manifest 翻回 + 按 scope 同步工作区登记；未知 404", async () => {
    const routes = pluginsRoutes(scopeDeps);
    await routes["POST /plugins/install"](jsonReq("POST", "/plugins/install", { source: `path:${srcDir}`, name: "route-plugin4", scope: "workspace" }));
    // 模拟连败自动停用的落点：manifest.enabled=false + 连接器翻 false
    const m = loadManifest();
    m.plugins.find((p) => p.name === "route-plugin4")!.enabled = false;
    saveManifest(m);
    setPluginConnectorInAllWorkspaces(SCOPE_ROOT, "route-plugin4", false);
    expect(readMcp(scopeFiles.cur).find((x) => x.name === "plugin:route-plugin4")!.enabled).toBe(false);
    // scope=workspace → enable 只翻当前工作区
    const res = await routes["POST /plugins/enable"](jsonReq("POST", "/plugins/enable", { name: "route-plugin4" }));
    const out = await res.json();
    expect(out.ok).toBe(true);
    expect(out.plugin.enabled).toBe(true);
    expect(out.registered).toBe(1);
    expect(loadManifest().plugins.find((p) => p.name === "route-plugin4")!.enabled).toBe(true);
    expect(readMcp(scopeFiles.cur).find((x) => x.name === "plugin:route-plugin4")!.enabled).toBe(true);
    // 未知插件 404
    expect((await routes["POST /plugins/enable"](jsonReq("POST", "/plugins/enable", { name: "ghost" }))).status).toBe(404);
  });
  test("卸载清全工作区（注入 wfRoot）；upgrade 按记录 scope 刷新登记", async () => {
    const routes = pluginsRoutes(scopeDeps);
    await routes["POST /plugins/install"](jsonReq("POST", "/plugins/install", { source: `path:${srcDir}`, name: "route-plugin3", scope: "workspace" }));
    // upgrade（path 通道重拷贝）按 manifest.scope=workspace → 只刷新当前工作区，不外溢
    const up = await (await routes["POST /plugins/upgrade"](jsonReq("POST", "/plugins/upgrade", { name: "route-plugin3" }))).json();
    expect(up.ok).toBe(true);
    expect(readMcp(scopeFiles.cur).some((x) => x.name === "plugin:route-plugin3")).toBe(true);
    expect(readMcp(scopeFiles.other).some((x) => x.name === "plugin:route-plugin3")).toBe(false);
    // 卸载全工作区清理（与 all 作用域对称）
    const del = await (await routes["POST /plugins/uninstall"](jsonReq("POST", "/plugins/uninstall", { name: "route-plugin3", confirm: true }))).json();
    expect(del.ok).toBe(true);
    for (const f of Object.values(scopeFiles)) expect(readMcp(f).some((x) => x.name === "plugin:route-plugin3")).toBe(false);
    expect(loadManifest().plugins.some((p) => p.name === "route-plugin3")).toBe(false);
  });
});
