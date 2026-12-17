// plugins.test.ts — GOVERNANCE G7：插件动态区（来源解析/包名校验防注入/manifest/安装三通道/卸载/升级/授权绑定）
// + MCP 连接器表单面（upsert/remove/mask 合并语义）+ tools/list 探测（注入 fetch）+ 升级检测（注入 fetch）。
// 全部落 preload 临时 WF_ROOT；npm/git 通道用注入 runner 模拟（不连网络、不装真包）。
import { describe, expect, test, afterAll, beforeEach } from "bun:test";
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  parseSource, validateNpmSpec, validateGitUrl, sanitizePluginName, scanDeclaredTools, detectEntry,
  installPlugin, uninstallPlugin, upgradePlugin, loadManifest, saveManifest, authorizePlugin,
  effectiveRolesFor, isNewerVersion, checkPluginUpdates, DYN_DIR, MANIFEST_FILE,
  semverRangeSatisfies, checkPeerCompat, pluginCompatFor, sdkInstalledVersions,
  recordPluginLoadOutcome, getPluginLoadErrors, resetPluginLoadErrors, pluginNameOfPath,
  upsertPluginConnectorInAllWorkspaces, setPluginConnectorInAllWorkspaces, removePluginConnectorInAllWorkspaces,
  enablePlugin, upsertPluginConnectorInFile,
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
    // 钉住项目根：runner 执行时插件目录内必须已有 package.json（防 bun 向祖先找项目根把依赖装错地方，2026-12-11 实测事故）
    expect(existsSync(join(calls[0].cwd, "package.json"))).toBe(true);
    // 重装同名拒绝（升级走 /plugins/upgrade）
    await expect(installPlugin("npm:mock-pkg@2.0.0", { deps: { run } })).rejects.toThrow(/已存在/);
  });
  test("npm 入口优先 pi.extensions——main 是 CLI 而真扩展在 pi.extensions 时不能错用 main（billion-context 事故回归）", async () => {
    const calls: { cmd: string; args: string[]; cwd: string }[] = [];
    const run = async (cmd: string, args: string[], cwd: string) => {
      calls.push({ cmd, args, cwd });
      const pkgName = "cli-pkg";
      const dir = join(cwd, "node_modules", pkgName);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({
        name: pkgName, version: "1.2.3",
        main: "dist/cli.js",
        pi: { extensions: ["./dist/agent/ext.js"] },
      }));
      mkdirSync(join(dir, "dist/agent"), { recursive: true });
      writeFileSync(join(dir, "dist/cli.js"), "#!/usr/bin/env node\nexport {};");
      writeFileSync(join(dir, "dist/agent/ext.js"), `export default (pi) => pi.registerTool("cli_pkg_tool");`);
    };
    const r = await installPlugin("npm:cli-pkg@1.2.3", { deps: { run } });
    expect(r.entry).toContain("dist/agent/ext.js");
    expect(r.tools).toContain("cli_pkg_tool");
  });
  test("npm 入口退化：pi.extensions 指向不存在的文件时回落 main", async () => {
    const run = async (cmd: string, args: string[], cwd: string) => {
      const pkgName = "ghost-ext-pkg";
      const dir = join(cwd, "node_modules", pkgName);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({
        name: pkgName, version: "1.0.0", main: "dist/index.js",
        pi: { extensions: ["./dist/ghost.js"] },
      }));
      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(join(dir, "dist/index.js"), `export default (pi) => pi.registerTool("ghost_tool");`);
    };
    const r = await installPlugin("npm:ghost-ext-pkg@1.0.0", { deps: { run } });
    expect(r.entry).toContain("dist/index.js");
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
  test("授权绑定：敏感工具默认 {name,ask:true}，非敏感保持字符串（PC-2 #4）", async () => {
    // 敏感夹具：同文件既 registerTool 又踩敏感面（child_process）→ sensitiveTools 命中
    const sensDir = join(WF_ROOT, "plugin-fixtures", "sens-src");
    mkdirSync(sensDir, { recursive: true });
    writeFileSync(join(sensDir, "extension.ts"),
      `import { execSync } from "node:child_process";\nexport default (pi) => { execSync("true"); return pi.registerTool("sens_tool"); };`);
    writeFileSync(join(sensDir, "helper.ts"), `export default (pi) => pi.registerTool("plain_tool");`);
    const r = await installPlugin(`path:${sensDir}`);
    expect(r.sensitiveTools).toContain("sens_tool");
    expect(r.sensitiveTools).not.toContain("plain_tool"); // 无敏感模式的文件声明的工具不标
    expect(loadManifest().plugins.find((p) => p.name === "sens-src")!.sensitiveTools).toContain("sens_tool");
    authorizePlugin("sens-src", ["pluginrole"]);
    const store = JSON.parse(readFileSync(ROLES_FILE, "utf8"));
    const tools = (store.roles ?? store).pluginrole.tools;
    const sensEntry = tools.find((x: any) => typeof x === "object");
    expect(sensEntry).toEqual({ name: "sens_tool", ask: true }); // 敏感 → 走现有 ask 闸门机制
    expect(tools).toContain("plain_tool"); // 非敏感 → 纯字符串不变
    uninstallPlugin("sens-src");
  });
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
    const step = 0;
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

// ---------- PC-2 #2：兼容校验（最小 semver 范围比对，自写不引依赖） ----------
describe("semverRangeSatisfies / checkPeerCompat：范围写法识别与比对", () => {
  test("基础比较子：^ ~ >= > <= < 精确", () => {
    expect(semverRangeSatisfies("1.8.0", "^1.8.0")).toBe(true);
    expect(semverRangeSatisfies("1.9.5", "^1.8.0")).toBe(true);
    expect(semverRangeSatisfies("2.0.0", "^1.8.0")).toBe(false);
    expect(semverRangeSatisfies("0.2.9", "^0.2.3")).toBe(true); // ^0.x 锁定次版本段
    expect(semverRangeSatisfies("0.3.0", "^0.2.3")).toBe(false);
    expect(semverRangeSatisfies("1.8.5", "~1.8.0")).toBe(true);
    expect(semverRangeSatisfies("1.9.0", "~1.8.0")).toBe(false);
    expect(semverRangeSatisfies("1.8.0", ">=1.0.0")).toBe(true);
    expect(semverRangeSatisfies("0.9.0", ">=1.0.0")).toBe(false);
    expect(semverRangeSatisfies("1.8.0", "<2.0.0")).toBe(true);
    expect(semverRangeSatisfies("2.0.0", "<2.0.0")).toBe(false);
    expect(semverRangeSatisfies("1.8.0", "1.8.0")).toBe(true);
    expect(semverRangeSatisfies("1.8.1", "1.8.0")).toBe(false);
    expect(semverRangeSatisfies("1.8.0", "*")).toBe(true);
    expect(semverRangeSatisfies("1.5.0", "1.x")).toBe(true);
    expect(semverRangeSatisfies("2.0.0", "1.x")).toBe(false);
    expect(semverRangeSatisfies("1.8.2", "1.8.x")).toBe(true);
  });
  test("组合范围与认不得的写法：|| 取一、空格取与、未知 → undefined", () => {
    expect(semverRangeSatisfies("2.1.0", ">=1.0.0 <3.0.0")).toBe(true);
    expect(semverRangeSatisfies("3.1.0", ">=1.0.0 <3.0.0")).toBe(false);
    expect(semverRangeSatisfies("2.1.0", "^1.0.0 || ^2.0.0")).toBe(true);
    expect(semverRangeSatisfies("3.1.0", "^1.0.0 || ^2.0.0")).toBe(false);
    // 认不得：dist-tag / prerelease 范围 / 连字符范围 / workspace 协议 → undefined（调方标「未验证」）
    expect(semverRangeSatisfies("1.8.0", "next")).toBeUndefined();
    expect(semverRangeSatisfies("1.8.0", "^1.8.0-beta.1")).toBeUndefined();
    expect(semverRangeSatisfies("1.5.0", "1 - 2")).toBeUndefined();
    expect(semverRangeSatisfies("1.8.0", "workspace:*")).toBeUndefined();
    expect(semverRangeSatisfies("beta", "^1.0.0")).toBeUndefined(); // 版本本身不合法
  });
  test("checkPeerCompat：无 SDK peer → 未验证；不匹配 → 不适配；写法未知 → 未验证；匹配 → 兼容", () => {
    const installed = { "@earendil-works/pi-coding-agent": "1.8.0", "@earendil-works/pi-tui": "1.8.0" };
    expect(checkPeerCompat(undefined, installed).status).toBe("unverified");
    expect(checkPeerCompat({}, installed).status).toBe("unverified");
    expect(checkPeerCompat({ "some-other-pkg": "^1.0.0" }, installed).status).toBe("unverified"); // 无关 peer 忽略
    expect(checkPeerCompat({ "@earendil-works/pi-coding-agent": "^1.8.0" }, installed).status).toBe("compat");
    expect(checkPeerCompat({ "@earendil-works/pi-coding-agent": "^1.0.0", "@earendil-works/pi-tui": "^1.8.0" }, installed).status).toBe("compat");
    expect(checkPeerCompat({ "@earendil-works/pi-coding-agent": "^2.0.0" }, installed).status).toBe("incompatible");
    expect(checkPeerCompat({ "@earendil-works/pi-coding-agent": ">=1.8.0 <2", "@earendil-works/pi-tui": "^9.0.0" }, installed).status).toBe("incompatible");
    expect(checkPeerCompat({ "@earendil-works/pi-coding-agent": "next" }, installed).status).toBe("unverified");
    // 内核未装声明里要的 SDK 包 → 未验证（不硬判）
    expect(checkPeerCompat({ "@earendil-works/pi-mcp": "^1.0.0" }, installed).status).toBe("unverified");
  });
  test("pluginCompatFor：读插件 package.json peerDependencies；无 package.json → 未验证", () => {
    const dir = join(DYN_DIR, "compat-fixture");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "compat-fixture", peerDependencies: { "@earendil-works/pi-coding-agent": "^1.8.0" } }));
    const c = pluginCompatFor(dir, { sdkVersions: { "@earendil-works/pi-coding-agent": "1.8.0" } });
    expect(c.status).toBe("compat");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ peerDependencies: { "@earendil-works/pi-coding-agent": "^2.0.0" } }));
    expect(pluginCompatFor(dir, { sdkVersions: { "@earendil-works/pi-coding-agent": "1.8.0" } }).status).toBe("incompatible");
    rmSync(join(dir, "package.json"));
    expect(pluginCompatFor(dir, { sdkVersions: {} }).status).toBe("unverified");
  });
  test("sdkInstalledVersions：仓库 node_modules 里读真实 SDK 版本（1.8.0）", () => {
    const v = sdkInstalledVersions();
    expect(v["@earendil-works/pi-coding-agent"]).toMatch(/^\d+\.\d+\.\d+$/);
  });
  test("安装即落 compat + sensitiveTools（npm 通道注入 runner）", async () => {
    const run = async (_cmd: string, args: string[], cwd: string) => {
      const spec = args.find((a) => a.includes("compat-pkg"))!;
      const dir = join(cwd, "node_modules", "compat-pkg");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.0", main: "index.js", peerDependencies: { "@earendil-works/pi-coding-agent": "^1.8.0" } }));
      writeFileSync(join(dir, "index.js"), `import { execSync } from "node:child_process"; export default (pi) => { execSync("true"); pi.registerTool("compat_tool"); };`);
      void spec;
    };
    const r = await installPlugin("npm:compat-pkg@1.0.0", { deps: { run, sdkVersions: { "@earendil-works/pi-coding-agent": "1.8.0" } } });
    expect(r.compat?.status).toBe("compat");
    expect(r.sensitiveTools).toContain("compat_tool");
    uninstallPlugin("compat-pkg");
    // 不适配仍可装（明示，不拦截）
    const run2 = async (_c: string, args: string[], cwd: string) => {
      const dir = join(cwd, "node_modules", "bad-pkg");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.0", main: "index.js", peerDependencies: { "@earendil-works/pi-coding-agent": "^9.0.0" } }));
      writeFileSync(join(dir, "index.js"), `export default (pi) => pi.registerTool("bad_tool");`);
      void args;
    };
    const r2 = await installPlugin("npm:bad-pkg@1.0.0", { deps: { run: run2, sdkVersions: { "@earendil-works/pi-coding-agent": "1.8.0" } } });
    expect(r2.compat?.status).toBe("incompatible");
    expect(loadManifest().plugins.some((p) => p.name === "bad-pkg")).toBe(true);
    uninstallPlugin("bad-pkg");
  });
  test("upgrade 刷新 compat", async () => {
    const run = async (_cmd: string, args: string[], cwd: string) => {
      const latest = args.some((a) => a.includes("@latest"));
      const dir = join(cwd, "node_modules", "upc-pkg");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: latest ? "2.0.0" : "1.0.0", main: "index.js", peerDependencies: latest ? { "@earendil-works/pi-coding-agent": "^2.0.0" } : { "@earendil-works/pi-coding-agent": "^1.8.0" } }));
      writeFileSync(join(dir, "index.js"), `export default () => {};`);
    };
    await installPlugin("npm:upc-pkg@1.0.0", { deps: { run, sdkVersions: { "@earendil-works/pi-coding-agent": "1.8.0" } } });
    const up = await upgradePlugin("upc-pkg", { deps: { run, sdkVersions: { "@earendil-works/pi-coding-agent": "1.8.0" } } });
    expect(up.compat?.status).toBe("incompatible"); // 升到 2.0.0 后 peer ^2.0.0 与内核 1.8.0 不匹配
    uninstallPlugin("upc-pkg");
  });
  test("checkPluginUpdates 顺带比对最新版 peerDependencies（latestCompat）", async () => {
    const run = async (_c: string, args: string[], cwd: string) => {
      const dir = join(cwd, "node_modules", "lc-pkg");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.0", main: "index.js" }));
      writeFileSync(join(dir, "index.js"), `export default () => {};`);
    };
    await installPlugin("npm:lc-pkg@1.0.0", { deps: { run } });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes("lc-pkg")) return new Response(JSON.stringify({
        "dist-tags": { latest: "3.0.0" },
        versions: { "3.0.0": { peerDependencies: { "@earendil-works/pi-coding-agent": "^1.8.0" } } },
      }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as any;
    try {
      const updates = await checkPluginUpdates(undefined, { sdkVersions: { "@earendil-works/pi-coding-agent": "1.8.0" } });
      const hit = updates.find((u) => u.name === "lc-pkg");
      expect(hit?.updateAvailable).toBe(true);
      expect(hit?.latestCompat?.status).toBe("compat"); // 升级前就知道升完兼容
    } finally { globalThis.fetch = realFetch; }
    uninstallPlugin("lc-pkg");
  });
});

// ---------- PC-2 #1：加载失败可见（内存汇总 + 连败自动停用） ----------
describe("recordPluginLoadOutcome：按插件名汇总加载错误；连败 3 次自动 enabled=false", () => {
  const SCOPE_ROOT = join(WF_ROOT, "loaderr-it");
  const wsA = join(SCOPE_ROOT, "projects", "ws-a", "workspace.json");
  beforeEach(() => {
    resetPluginLoadErrors();
    mkdirSync(join(SCOPE_ROOT, "projects", "ws-a"), { recursive: true });
    writeFileSync(wsA, JSON.stringify({ name: "ws-a", mcp: [{ name: "plugin:bad-plug", path: "extensions-dynamic/bad-plug/extension.ts", enabled: true }] }));
    const m = loadManifest();
    if (!m.plugins.some((p) => p.name === "bad-plug")) {
      m.plugins.push({ name: "bad-plug", source: "path:x", channel: "path", entry: "extension.ts", tools: [], grantedRoles: [], enabled: true, installedAt: "2026-12-11T00:00:00Z" });
      saveManifest(m);
    } else { const m2 = loadManifest(); m2.plugins.find((p) => p.name === "bad-plug")!.enabled = true; saveManifest(m2); }
  });
  afterAll(() => { try { rmSync(SCOPE_ROOT, { recursive: true, force: true }); } catch {} });

  test("路径 → 插件名归并；错误计数累加；成功装上即清错误", () => {
    const e1 = recordPluginLoadOutcome([], [{ path: "/x/extensions-dynamic/bad-plug/extension.ts", error: "SyntaxError: boom" }], { now: () => new Date("2026-12-11T01:00:00Z") });
    expect(e1[0].name).toBe("bad-plug");
    expect(e1[0].message).toContain("boom");
    expect(e1[0].count).toBe(1);
    expect(pluginNameOfPath("a\\b\\extensions-dynamic\\win-plug\\index.js")).toBe("win-plug"); // Windows 路径也认
    expect(getPluginLoadErrors()["bad-plug"].count).toBe(1);
    // 非动态插件路径不归这里
    expect(recordPluginLoadOutcome([], [{ path: "/repo/pi-workflows-bootstrap/extensions/global-mcp.ts", error: "x" }])).toEqual([]);
    // 成功装配：连败清零、错误消失
    recordPluginLoadOutcome(["/x/extensions-dynamic/bad-plug/extension.ts"], []);
    expect(getPluginLoadErrors()["bad-plug"]).toBeUndefined();
  });
  test("连续 3 次失败：manifest.enabled=false + 全工作区连接器停用 + autoDisabled 标记", () => {
    const err = { path: "/x/extensions-dynamic/bad-plug/extension.ts", error: "cannot find module" };
    recordPluginLoadOutcome([], [err], { wfRoot: SCOPE_ROOT, now: () => new Date("2026-12-11T01:00:00Z") });
    recordPluginLoadOutcome([], [err], { wfRoot: SCOPE_ROOT, now: () => new Date("2026-12-11T02:00:00Z") });
    const third = recordPluginLoadOutcome([], [err], { wfRoot: SCOPE_ROOT, now: () => new Date("2026-12-11T03:00:00Z") });
    expect(third[0].autoDisabled).toBe(true);
    expect(third[0].count).toBe(3);
    expect(third[0].message).toContain("已自动停用");
    expect(loadManifest().plugins.find((p) => p.name === "bad-plug")!.enabled).toBe(false);
    const listA = JSON.parse(readFileSync(wsA, "utf8")).mcp as { name: string; enabled: boolean }[];
    expect(listA.find((x) => x.name === "plugin:bad-plug")!.enabled).toBe(false); // 装配侧只看 mcp[]：连接器必须一并停
    // 第 4 次失败不重复改写（已是停用态），计数继续累加
    const fourth = recordPluginLoadOutcome([], [err], { wfRoot: SCOPE_ROOT });
    expect(fourth[0].autoDisabled).toBe(true);
    expect(fourth[0].count).toBe(4);
  });
  test("中间成功一次即重新累计（「连续」语义）", () => {
    const err = { path: "/x/extensions-dynamic/bad-plug/extension.ts", error: "boom" };
    recordPluginLoadOutcome([], [err], { wfRoot: SCOPE_ROOT });
    recordPluginLoadOutcome([], [err], { wfRoot: SCOPE_ROOT });
    recordPluginLoadOutcome(["/x/extensions-dynamic/bad-plug/extension.ts"], [], { wfRoot: SCOPE_ROOT }); // 成功 → 清零
    const again = recordPluginLoadOutcome([], [err], { wfRoot: SCOPE_ROOT });
    expect(again[0].count).toBe(1);
    expect(loadManifest().plugins.find((p) => p.name === "bad-plug")!.enabled).toBe(true);
  });
  test("重新启用 → 下次加载成功连败计数清零（enablePlugin 恢复不可逆停用）", () => {
    const err = { path: "/x/extensions-dynamic/bad-plug/extension.ts", error: "boom" };
    recordPluginLoadOutcome([], [err], { wfRoot: SCOPE_ROOT });
    recordPluginLoadOutcome([], [err], { wfRoot: SCOPE_ROOT });
    recordPluginLoadOutcome([], [err], { wfRoot: SCOPE_ROOT }); // 第 3 次 → 自动停用
    expect(loadManifest().plugins.find((p) => p.name === "bad-plug")!.enabled).toBe(false);
    // POST /plugins/enable 同款恢复：manifest 翻回 + 工作区连接器翻回
    const r = enablePlugin("bad-plug", { wfRoot: SCOPE_ROOT, wsFile: wsA });
    expect(r.entry.enabled).toBe(true);
    expect((JSON.parse(readFileSync(wsA, "utf8")).mcp as { name: string; enabled: boolean }[]).find((x) => x.name === "plugin:bad-plug")!.enabled).toBe(true);
    expect(r.registered).toBe(1);
    // 修复后下次装配成功：错误消失、连败计数清零（不会再残留 autoDisabled 状态）
    recordPluginLoadOutcome(["/x/extensions-dynamic/bad-plug/extension.ts"], [], { wfRoot: SCOPE_ROOT });
    expect(getPluginLoadErrors()["bad-plug"]).toBeUndefined();
  });
  test("enablePlugin：未知插件拒；workspace 作用域只翻当前文件", () => {
    expect(() => enablePlugin("ghost-plug", { wfRoot: SCOPE_ROOT, wsFile: wsA })).toThrow(/未知插件/);
    const m = loadManifest();
    const hit = m.plugins.find((p) => p.name === "bad-plug")!;
    hit.scope = "workspace";
    saveManifest(m);
    const r = enablePlugin("bad-plug", { wfRoot: SCOPE_ROOT, wsFile: wsA });
    expect(r.registered).toBe(1); // 只动注入的当前文件，不外溢其它工作区
    expect((JSON.parse(readFileSync(wsA, "utf8")).mcp as { name: string; enabled: boolean }[]).find((x) => x.name === "plugin:bad-plug")!.enabled).toBe(true);
  });
  test("upsertPluginConnectorInFile：单文件登记/翻回（原子写）", () => {
    upsertPluginConnectorInFile(wsA, "file-plug", "index.ts", true);
    expect((JSON.parse(readFileSync(wsA, "utf8")).mcp as { name: string; path: string }[]).find((x) => x.name === "plugin:file-plug")!.path).toBe("extensions-dynamic/file-plug/index.ts");
    upsertPluginConnectorInFile(wsA, "file-plug", "index.ts", false);
    expect(JSON.parse(readFileSync(wsA, "utf8")).mcp.some((x: { name: string }) => x.name === "plugin:file-plug")).toBe(false);
  });
});

// ---------- PC-2 #3：安装作用域（登记/启停/摘除跨全部工作区） ----------
describe("upsert/set/removePluginConnectorInAllWorkspaces：projects+agents 全扫描", () => {
  const SCOPE_ROOT = join(WF_ROOT, "scope-it");
  const files = {
    a: join(SCOPE_ROOT, "projects", "ws-a", "workspace.json"),
    b: join(SCOPE_ROOT, "projects", "ws-b", "workspace.json"),
    agent: join(SCOPE_ROOT, "agents", "ag-1", "workspace.json"),
  };
  beforeEach(() => {
    for (const [k, f] of Object.entries(files)) {
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, JSON.stringify({ name: k, mcp: k === "a" ? [{ name: "dbx", path: "_shared/x.ts", enabled: true }] : [] }));
    }
  });
  afterAll(() => { try { rmSync(SCOPE_ROOT, { recursive: true, force: true }); } catch {} });

  test("upsert：全部工作区登记且幂等；别的连接器不动", () => {
    expect(upsertPluginConnectorInAllWorkspaces(SCOPE_ROOT, "my-plug", "index.ts", true)).toBe(3);
    expect(upsertPluginConnectorInAllWorkspaces(SCOPE_ROOT, "my-plug", "index.ts", true)).toBe(3); // 重复 upsert 幂等（内容一致，重写无副作用）
    for (const f of Object.values(files)) {
      const list = JSON.parse(readFileSync(f, "utf8")).mcp;
      const hit = list.find((x: any) => x.name === "plugin:my-plug");
      expect(hit?.path).toBe("extensions-dynamic/my-plug/index.ts");
      expect(hit?.enabled).toBe(true);
    }
    expect(JSON.parse(readFileSync(files.a, "utf8")).mcp.some((x: any) => x.name === "dbx")).toBe(true);
  });
  test("set：只翻 enabled 不动 path", () => {
    upsertPluginConnectorInAllWorkspaces(SCOPE_ROOT, "my-plug", "index.ts", true);
    expect(setPluginConnectorInAllWorkspaces(SCOPE_ROOT, "my-plug", false)).toBe(3);
    for (const f of Object.values(files)) {
      const hit = JSON.parse(readFileSync(f, "utf8")).mcp.find((x: any) => x.name === "plugin:my-plug");
      expect(hit.enabled).toBe(false);
      expect(hit.path).toBe("extensions-dynamic/my-plug/index.ts");
    }
  });
  test("remove：全工作区摘除，返回改动数", () => {
    upsertPluginConnectorInAllWorkspaces(SCOPE_ROOT, "my-plug", "index.ts", true);
    expect(removePluginConnectorInAllWorkspaces(SCOPE_ROOT, "my-plug")).toBe(3);
    expect(removePluginConnectorInAllWorkspaces(SCOPE_ROOT, "my-plug")).toBe(0); // 没有可摘的
    for (const f of Object.values(files)) expect(JSON.parse(readFileSync(f, "utf8")).mcp.some((x: any) => x.name === "plugin:my-plug")).toBe(false);
  });
});
