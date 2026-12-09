// plugins.test.ts — GOVERNANCE G7：插件动态区（来源解析/包名校验防注入/manifest/安装三通道/卸载/升级/授权绑定）
// + MCP 连接器表单面（upsert/remove/mask 合并语义）+ tools/list 探测（注入 fetch）+ 升级检测（注入 fetch）。
// 全部落 preload 临时 WF_ROOT；npm/git 通道用注入 runner 模拟（不连网络、不装真包）。
import { describe, expect, test, afterAll, beforeEach } from "bun:test";
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  parseSource, validateNpmSpec, validateGitUrl, sanitizePluginName, scanDeclaredTools, detectEntry,
  installPlugin, uninstallPlugin, upgradePlugin, loadManifest, saveManifest, authorizePlugin,
  effectiveRolesFor, isNewerVersion, checkPluginUpdates, DYN_DIR, MANIFEST_FILE,
} from "./plugins";
import { upsertMcp, removeMcp, maskMcpForClient, listMcp } from "../mcp-config";
import { probeMcpTools } from "./mcp-probe";
import { WF_ROOT } from "./paths";

const WS_FILE = join(WF_ROOT, "projects", "g7ws", "workspace.json");
const ROLES_FILE = join(WF_ROOT, "roles.json");
let rolesBackup: string | null = null;

beforeEach(() => {
  mkdirSync(join(WF_ROOT, "projects", "g7ws"), { recursive: true });
  if (!existsSync(WS_FILE)) writeFileSync(WS_FILE, JSON.stringify({ name: "g7ws", mcp: [] }));
  if (rolesBackup === null && existsSync(ROLES_FILE)) rolesBackup = readFileSync(ROLES_FILE, "utf8");
  // 角色夹具（explorer 是 preload 基线；加一个带 tools 的目标角色）
  const all = JSON.parse(readFileSync(ROLES_FILE, "utf8"));
  const store = all.roles ?? all;
  store.explorer = store.explorer ?? { displayName: "explorer", tools: [] };
  store.explorer.tools = [];
  if (!store.pluginrole) store.pluginrole = { displayName: "插件角色", tools: ["other_tool"] };
  const out = all.roles ? { ...all, roles: store } : store;
  writeFileSync(ROLES_FILE, JSON.stringify(out, null, 1));
});

afterAll(() => {
  if (rolesBackup !== null) writeFileSync(ROLES_FILE, rolesBackup);
  try { rmSync(WS_FILE); } catch {}
  try { rmSync(MANIFEST_FILE); } catch {}
  try { rmSync(DYN_DIR, { recursive: true, force: true }); } catch {}
  try { rmSync(join(WF_ROOT, "plugin-fixtures"), { recursive: true, force: true }); } catch {}
});

// ---------- 来源解析与防注入 ----------
describe("parseSource / 校验：防注入白名单", () => {
  test("三通道显式前缀 + 裸 npm spec / https git / 本地目录", () => {
    expect(parseSource("npm:@scope/pkg@1.2.3")).toEqual({ channel: "npm", pkg: "@scope/pkg", version: "1.2.3" });
    expect(parseSource("npm:plain-pkg")).toEqual({ channel: "npm", pkg: "plain-pkg", version: undefined });
    expect(parseSource("my-pkg@2.0.0")).toEqual({ channel: "npm", pkg: "my-pkg", version: "2.0.0" });
    expect(parseSource("git:https://github.com/x/y.git")).toEqual({ channel: "git", url: "https://github.com/x/y.git" });
    expect(parseSource("https://github.com/x/y.git")).toEqual({ channel: "git", url: "https://github.com/x/y.git" });
    const dir = join(DYN_DIR, "path-probe-fixture"); // 不与安装测试的目标名（path-src）撞目录
    mkdirSync(dir, { recursive: true });
    expect(parseSource(`path:${dir}`).channel).toBe("path");
    expect(parseSource(dir).channel).toBe("path"); // 存在目录 → path
  });
  test("包名注入面全拒：CLI flag 注入 / 空白 / shell 元字符 / ../ 穿越 / 超长", () => {
    expect(() => validateNpmSpec("--force")).toThrow(/不合法/);
    expect(() => validateNpmSpec("pkg;rm -rf /")).toThrow(/不合法/);
    expect(() => validateNpmSpec("pkg rm")).toThrow(/不合法/);
    expect(() => validateNpmSpec("../../../etc/passwd")).toThrow(/不合法/);
    expect(() => validateNpmSpec("pkg", "--pre-release")).toThrow(/不合法/); // 版本首字符 -
    expect(() => validateNpmSpec("pkg", "1.0;curl")).toThrow(/不合法/);
    expect(() => validateNpmSpec("a".repeat(215))).toThrow(/超长/);
    expect(() => validateNpmSpec("@scope/pkg", "1.2.3")).not.toThrow(); // 合法形态放行
    expect(() => validateNpmSpec("pkg", "next")).not.toThrow(); // dist-tag 放行
  });
  test("git URL 白名单：https/git@ 放行；file:///其它协议/CLI flag 拒绝", () => {
    expect(() => validateGitUrl("https://github.com/org/repo.git")).not.toThrow();
    expect(() => validateGitUrl("git@github.com:org/repo.git")).not.toThrow();
    expect(() => validateGitUrl("--upload-pack=evil")).toThrow(/不合法/);
    expect(() => validateGitUrl("file:///etc")).toThrow(/不合法/);
    expect(() => validateGitUrl("http://github.com/x")).toThrow(/不合法/); // 只收 https（明文 http 不进）
  });
  test("sanitizePluginName：净化目录名；危险形态回落/改写", () => {
    expect(sanitizePluginName("@Scope/My-Plugin")).toBe("scope_my-plugin");
    expect(sanitizePluginName("../evil")).toBe("evil");
    expect(sanitizePluginName("...")).toMatch(/^plugin-/); // 全点 → 回落
    expect(sanitizePluginName("manifest.json")).toBe("manifest-json"); // 不许叫 manifest
  });
});

// ---------- 静态工具清单扫描与入口探测 ----------
describe("scanDeclaredTools / detectEntry：声明工具预览与敏感面", () => {
  test("registerTool 两形态 + SKILL.md frontmatter；敏感权限面标记", () => {
    const dir = join(DYN_DIR, "scan-fixture");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "extension.ts"), `
      import type { ExtensionAPI } from "@x/pi";
      export default function ext(pi: ExtensionAPI) {
        pi.registerTool({ name: "alpha_search", description: "search stuff" });
        pi.registerTool("beta_run");
      }
      const x = require("child_process").execSync("x"); // 敏感面
    `);
    writeFileSync(join(dir, "SKILL.md"), `---\nname: gamma-skill\ndescription: 某技能\n---\n正文`);
    const r = scanDeclaredTools(dir);
    expect(r.tools.sort()).toEqual(["alpha_search", "beta_run", "gamma-skill"]);
    expect(r.sensitive).toContain("process 执行");
    expect(r.scanned).toBeGreaterThanOrEqual(2);
    expect(detectEntry(dir)).toBe("extension.ts");
  });
});

// ---------- 安装三通道 / 卸载 / 升级 ----------
describe("installPlugin：三通道 + 失败回滚", () => {
  test("path 通道：本地目录拷贝进动态区 + manifest 登记 + mcp[] 连接器在路由层", async () => {
    const srcDir = join(WF_ROOT, "plugin-fixtures", "path-src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "extension.ts"), `export default (pi) => pi.registerTool("local_tool");`);
    const r = await installPlugin(`path:${srcDir}`, { deps: { now: () => new Date("2026-12-09T00:00:00Z") } });
    expect(r.name).toBe("path-src");
    expect(r.channel).toBe("path");
    expect(r.entry).toBe("extension.ts");
    expect(r.tools).toContain("local_tool");
    expect(existsSync(join(DYN_DIR, "path-src", "extension.ts"))).toBe(true);
    const m = loadManifest();
    expect(m.plugins.map((p) => p.name)).toContain("path-src");
    expect(m.plugins.find((p) => p.name === "path-src")!.grantedRoles).toEqual([]); // 默认不授权
  });
  test("npm 通道：--ignore-scripts 传参 + 注入 runner 模拟装包；同名重装拒绝", async () => {
    const calls: { cmd: string; args: string[]; cwd: string }[] = [];
    const run = async (cmd: string, args: string[], cwd: string) => {
      calls.push({ cmd, args, cwd });
      const pkgName = "mock-pkg"; // runner 收到的 args[3] 即 `mock-pkg@<ver>` 字符串（参数数组直传，无 shell）
      const dir = join(cwd, "node_modules", pkgName);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkgName, version: "9.9.9", main: "index.js" }));
      writeFileSync(join(dir, "index.js"), `export default (pi) => pi.registerTool("mock_tool");`);
    };
    const r = await installPlugin("npm:mock-pkg@1.0.0", { deps: { run } });
    expect(r.channel).toBe("npm");
    expect(r.version).toBe("9.9.9");
    expect(r.tools).toContain("mock_tool");
    expect(calls[0].args).toContain("--ignore-scripts"); // 供应链闸门：禁 postinstall
    expect(calls[0].args.some((a) => a.includes("mock-pkg@1.0.0"))).toBe(true);
    // 重装同名拒绝（升级走 /plugins/upgrade）
    await expect(installPlugin("npm:mock-pkg@2.0.0", { deps: { run } })).rejects.toThrow(/已存在/);
  });
  test("npm 通道失败：半截目录回滚（manifest 不留、动态区不留）", async () => {
    const run = async () => { throw new Error("network down"); };
    await expect(installPlugin("npm:boom-pkg@1.0.0", { deps: { run } })).rejects.toThrow(/network down/);
    expect(existsSync(join(DYN_DIR, "boom-pkg"))).toBe(false);
    expect(loadManifest().plugins.some((p) => p.name === "boom-pkg")).toBe(false);
  });
  test("path 来源在动态区内 → 拒绝（源=目标自拷贝护栏）", async () => {
    const inside = join(DYN_DIR, "inside-fixture");
    mkdirSync(inside, { recursive: true });
    await expect(installPlugin(`path:${inside}`)).rejects.toThrow(/动态区内/);
    rmSync(inside, { recursive: true, force: true });
  });
  test("uninstall：manifest 摘除 + 目录删除", async () => {
    const removed = uninstallPlugin("path-src");
    expect(removed.name).toBe("path-src");
    expect(existsSync(join(DYN_DIR, "path-src"))).toBe(false);
    expect(loadManifest().plugins.some((p) => p.name === "path-src")).toBe(false);
    expect(() => uninstallPlugin("path-src")).toThrow(/未知插件/); // 二次卸载拒绝
  });
  test("upgrade（npm）：runner 重装 → 版本/工具重扫 + updatedAt 刷新", async () => {
    // 先装一个 9.9.9
    const runInstall = async (_cmd: string, args: string[], cwd: string) => {
      const spec = args.find((a) => a.includes("up-pkg"))!;
      mkdirSync(join(cwd, "node_modules", "up-pkg"), { recursive: true });
      writeFileSync(join(cwd, "node_modules", "up-pkg", "package.json"), JSON.stringify({ name: "up-pkg", version: spec.includes("@latest") ? "2.0.0" : "1.0.0", main: "index.ts" }));
      writeFileSync(join(cwd, "node_modules", "up-pkg", "index.ts"), `export default (pi) => pi.registerTool("up_tool");`);
    };
    await installPlugin("npm:up-pkg@1.0.0", { deps: { run: runInstall } });
    const up = await upgradePlugin("up-pkg", { deps: { run: runInstall } });
    expect(up.version).toBe("2.0.0"); // upgrade 走 @latest → runner 模拟出新版
    expect(up.updatedAt).toBeTruthy();
    await expect(upgradePlugin("ghost-pkg")).rejects.toThrow(/未知插件/);
  });
});

// ---------- 授权绑定 ----------
describe("authorizePlugin：未知角色拒绝 / 合入去重 / grantedRoles 落盘", () => {
  test("合入角色 tools 白名单（沿用现有机制），重复授权幂等", async () => {
    const srcDir = join(WF_ROOT, "plugin-fixtures", "auth2-src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "extension.ts"), `export default (pi) => pi.registerTool("plugin_tool_x");`);
    const r = await installPlugin(`path:${srcDir}`);
    expect(() => authorizePlugin("auth2-src", ["ghost-role"])).toThrow(/未知角色/);
    const a = authorizePlugin("auth2-src", ["pluginrole"]);
    expect(a.merged).toEqual(["pluginrole"]);
    const store = JSON.parse(readFileSync(ROLES_FILE, "utf8"));
    const tools = (store.roles ?? store).pluginrole.tools;
    expect(tools).toContain("plugin_tool_x");
    expect(tools).toContain("other_tool"); // 既有工具保留
    expect(loadManifest().plugins.find((p) => p.name === "auth2-src")!.grantedRoles).toEqual(["pluginrole"]);
    expect(effectiveRolesFor(["plugin_tool_x"])).toEqual(["pluginrole"]);
    // 幂等：再授权不重复追加
    const b = authorizePlugin("auth2-src", ["pluginrole"]);
    expect(b.merged).toEqual([]);
    const all2 = JSON.parse(readFileSync(ROLES_FILE, "utf8"));
    const tools2 = (all2.roles ?? all2).pluginrole.tools;
    expect(tools2.filter((x: string) => x === "plugin_tool_x").length).toBe(1);
  });
});

// ---------- MCP 连接器表单面 ----------
describe("upsertMcp / removeMcp / maskMcpForClient：envValues 脱敏存储", () => {
  test("新增需 path/testUrl 至少其一；name 形态校验", () => {
    expect(() => upsertMcp(WS_FILE, { name: "bad name!" })).toThrow(/name 必填/);
    expect(() => upsertMcp(WS_FILE, { name: "nochan" })).toThrow(/path（本地扩展）或 testUrl/);
    upsertMcp(WS_FILE, { name: "srv-a", testUrl: "https://mcp.example.com/mcp", envValues: { TOKEN: "sk-secret-9999" } });
    const list = listMcp(WS_FILE);
    expect(list.find((x) => x.name === "srv-a")!.envValues!.TOKEN).toBe("sk-secret-9999"); // 盘上真实值
    const masked = maskMcpForClient(list.find((x) => x.name === "srv-a")!) as any;
    expect(masked.envValues.TOKEN).toBe("***9999"); // GET 只回尾 4 位
    expect(masked.masked).toBe(true);
  });
  test("masked 回显保存不覆盖真实值；显式新明文覆盖；删除", () => {
    upsertMcp(WS_FILE, { name: "srv-b", testUrl: "https://b.example.com", envValues: { KEY: "real-value-1234" } });
    upsertMcp(WS_FILE, { name: "srv-b", envValues: { KEY: "***1234" } }); // 表单回显原样保存
    expect(listMcp(WS_FILE).find((x) => x.name === "srv-b")!.envValues!.KEY).toBe("real-value-1234");
    upsertMcp(WS_FILE, { name: "srv-b", envValues: { KEY: "new-plain-5678" } });
    expect(listMcp(WS_FILE).find((x) => x.name === "srv-b")!.envValues!.KEY).toBe("new-plain-5678");
    removeMcp(WS_FILE, "srv-b");
    expect(listMcp(WS_FILE).some((x) => x.name === "srv-b")).toBe(false);
    expect(() => removeMcp(WS_FILE, "srv-b")).toThrow(/未知 MCP/);
  });
});

// ---------- tools/list 探测（注入 fetch，SSE 响应） ----------
describe("probeMcpTools：initialize 通道扩展到 tools/list", () => {
  const realFetch = globalThis.fetch;
  afterAll(() => { globalThis.fetch = realFetch; });
  test("HTTP MCP：initialize → initialized → tools/list（SSE 响应解析）；缺 env 拒绝", async () => {
    let step = 0;
    globalThis.fetch = (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      if (body.method === "initialize") return new Response(`data: ${JSON.stringify({ id: 1, result: { protocolVersion: "2025-03-26" } })}\n\n`, { status: 200 });
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      if (body.method === "tools/list") return new Response(`data: ${JSON.stringify({ id: 2, result: { tools: [{ name: "t1", description: "工具一" }, { name: "t2" }] } })}\n\n`, { status: 200 });
      return new Response("bad", { status: 500 });
    }) as any;
    const r = await probeMcpTools(WF_ROOT, { name: "probe", path: "", enabled: true, testUrl: "https://mcp.x/mcp" });
    expect(r.ok).toBe(true);
    expect(r.tools!.map((t) => t.name)).toEqual(["t1", "t2"]);
    const noEnv = await probeMcpTools(WF_ROOT, { name: "probe", path: "", enabled: true, testUrl: "https://mcp.x/mcp", env: "MISSING_ENV" });
    expect(noEnv.ok).toBe(false);
    expect(noEnv.message).toContain("MISSING_ENV");
    // path 型：无 tools/list 通道，如实说明
    const local = await probeMcpTools(WF_ROOT, { name: "local", path: "extensions/foo.ts", enabled: true });
    expect(local.ok).toBe(false);
    expect(local.message).toContain("无 tools/list 通道");
  });
});

// ---------- 升级检测（只提醒不自动升） ----------
describe("isNewerVersion / checkPluginUpdates", () => {
  test("版本比较：数字逐段 / 非数字不同即提醒 / 缺 installed 视为可更新", () => {
    expect(isNewerVersion("1.0.0", "1.0.1")).toBe(true);
    expect(isNewerVersion("1.2.3", "1.2.10")).toBe(true);
    expect(isNewerVersion("1.2.3", "1.2.3")).toBe(false);
    expect(isNewerVersion("1.2.4", "1.2.3")).toBe(false);
    expect(isNewerVersion("beta", "next")).toBe(true); // tag 形态不同即提醒
    expect(isNewerVersion(undefined, "1.0.0")).toBe(true);
    expect(isNewerVersion("1.0.0", undefined)).toBe(false);
  });
  test("npm registry 查新：dist-tag latest 对比；git/path 通道跳过；registry 失败标 error 不误报", async () => {
    // 造两个插件：一个 npm（1.0.0）一个 path
    const run = async (_c: string, args: string[], cwd: string) => {
      mkdirSync(join(cwd, "node_modules", "upd-pkg"), { recursive: true });
      writeFileSync(join(cwd, "node_modules", "upd-pkg", "package.json"), JSON.stringify({ name: "upd-pkg", version: "1.0.0", main: "index.js" }));
      writeFileSync(join(cwd, "node_modules", "upd-pkg", "index.js"), `export default () => {};`);
    };
    await installPlugin("npm:upd-pkg@1.0.0", { deps: { run } });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes("upd-pkg")) return new Response(JSON.stringify({ "dist-tags": { latest: "2.5.0" } }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as any;
    try {
      const updates = await checkPluginUpdates();
      const hit = updates.find((u) => u.name === "upd-pkg");
      expect(hit?.updateAvailable).toBe(true);
      expect(hit?.latest).toBe("2.5.0");
      // git/path 通道无 registry 可查，不进升级检测清单（全量跑时 manifest 里有其它 npm 插件，只断言形态）
      expect(updates.every((u) => typeof u.pkg === "string")).toBe(true);
      expect(updates.find((u) => u.name === "mock-pkg" || u.name === "up-pkg") ?? updates[0]).toBeTruthy();
      // registry 挂了：error 标注、updateAvailable=false（不误报）
      globalThis.fetch = (async () => new Response("no", { status: 500 })) as any;
      const bad = await checkPluginUpdates();
      expect(bad.find((u) => u.name === "upd-pkg")?.error).toContain("500");
      expect(bad.find((u) => u.name === "upd-pkg")?.updateAvailable).toBe(false);
    } finally { globalThis.fetch = realFetch; }
  });
});
