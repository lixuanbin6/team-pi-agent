// plugins.ts — GOVERNANCE G7：插件动态区 + manifest + 安装/卸载/升级 + 升级检测（只提醒不自动升）。
// 与 WaPi 的差异（in-process 模式）：热加载语义 = 新会话生效 + 活跃会话标脏重建（安装响应提示影响面）；
// 插件 = 可拿 bash/dbx 权限的代码，供应链风险必须闸门管控：包名校验防注入、--ignore-scripts 禁 postinstall、
// 安装确认响应预览工具清单与敏感权限面、安装后默认不授权任何角色（权限进代码原则延伸）。
// 装配约定：动态扩展注册进 workspace.json mcp[]（复用既有加载/启停/标脏链路），manifest 记录来源与授权。
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, readdirSync, statSync, cpSync, renameSync } from "node:fs";
import { join, dirname, resolve as pathResolve } from "node:path";
import { execFile } from "node:child_process";
import { WF_ROOT } from "./paths";

export const DYN_DIR = join(WF_ROOT, "extensions-dynamic");
export const MANIFEST_FILE = join(DYN_DIR, "manifest.json");
export const NPM_REGISTRY = "https://registry.npmjs.org";

export interface PluginManifestEntry {
  name: string;           // 插件名 = 动态区目录名（净化后）
  source: string;         // 原始来源串（用户提交原样留档）
  channel: "npm" | "git" | "path";
  version?: string;       // npm 版本 / git HEAD 短 hash / path 无
  pkg?: string;           // npm 包名（升级检测用）
  entry: string;          // 入口文件（相对插件目录；pi 扩展工厂 .ts/.js）
  tools: string[];        // 静态扫描声明的工具清单（安装确认预览；实际以加载注册为准）
  grantedRoles: string[]; // 授权角色（POST /plugins/authorize 写；默认 []——安装后默认不授权）
  enabled: boolean;
  installedAt: string;
  updatedAt?: string;
}
export interface PluginManifest { plugins: PluginManifestEntry[] }

// ---------- manifest 读写（原子写，对齐 saveState 模式） ----------
export function loadManifest(): PluginManifest {
  try {
    const raw = JSON.parse(readFileSync(MANIFEST_FILE, "utf8"));
    return { plugins: Array.isArray(raw.plugins) ? raw.plugins : [] };
  } catch { return { plugins: [] }; }
}

export function saveManifest(m: PluginManifest): void {
  mkdirSync(DYN_DIR, { recursive: true });
  const tmp = MANIFEST_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(m, null, 2) + "\n");
  renameSync(tmp, MANIFEST_FILE); // 原子替换：写中途 kill 不留半截 manifest（对齐 saveState 模式）
}

// ---------- 来源解析与校验（防注入：包名/URL/路径严格白名单；执行全走 execFile 参数数组，不经 shell） ----------
export type ParsedSource =
  | { channel: "npm"; pkg: string; version?: string }
  | { channel: "git"; url: string }
  | { channel: "path"; dir: string };

const NPM_NAME_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const NPM_VERSION_RE = /^[0-9a-zA-Z][0-9a-zA-Z.\\/~^-]*$/; // semver / dist-tag / range；禁空白与 shell 元字符
const GIT_URL_RE = /^(https:\/\/[\w.-]+(?:\/[\w.@:~#%&+=/-]*)?|git@[\w.-]+:[\w./~-]+(?:\.git)?)$/;

export function parseSource(source: string, opts?: { allowMissingPath?: boolean }): ParsedSource {
  const s = String(source ?? "").trim();
  if (!s) throw new Error("source 必填（npm:pkg@ver | npm:<pkg>@<ver> | git:<url> | path:<本地目录>；裸 npm spec 亦可）");
  if (s.startsWith("npm:")) {
    const spec = s.slice(4).trim();
    const m = /^(@[^/]+\/[^@]+|[^@]+)(?:@(.+))?$/.exec(spec);
    if (!m) throw new Error(`npm 来源不合法：${spec}`);
    const pkg = m[1], version = m[2] || undefined;
    validateNpmSpec(pkg, version);
    return { channel: "npm", pkg, version };
  }
  if (s.startsWith("git:")) {
    const url = s.slice(4).trim();
    validateGitUrl(url);
    return { channel: "git", url };
  }
  if (s.startsWith("path:")) return { channel: "path", dir: s.slice(5).trim() };
  // 装来源：含 :// 判 git URL；存在目录判 path；否则按裸 npm spec（pkg / pkg@ver）
  if (/^https:\/\//.test(s) || /^git@/.test(s)) { validateGitUrl(s); return { channel: "git", url: s }; }
  if (s.startsWith("/") || s.startsWith("./") || s.startsWith("../") || existsSync(s)) return { channel: "path", dir: s };
  const m = /^(@[^/]+\/[^@]+|[^@]+)(?:@(.+))?$/.exec(s);
  if (m) { validateNpmSpec(m[1], m[2] || undefined); return { channel: "npm", pkg: m[1], version: m[2] || undefined }; }
  throw new Error(`无法识别的来源：${s.slice(0, 100)}`);
}

export function validateNpmSpec(pkg: string, version?: string): void {
  // 包名严格校验防注入（首字符禁 -：防被当成 CLI flag；禁空白/元字符：bun add 走参数数组本已无 shell，双保险）
  if (!pkg || !NPM_NAME_RE.test(pkg) || pkg.startsWith("-")) throw new Error(`npm 包名不合法：${JSON.stringify(pkg)}（防注入白名单：@scope/name 或 name，字母数字._-）`);
  if (pkg.length > 214) throw new Error("npm 包名超长（>214，npm 规范上限）");
  if (version !== undefined) {
    if (!version || !NPM_VERSION_RE.test(version) || version.startsWith("-")) throw new Error(`版本号不合法：${JSON.stringify(version)}`);
    if (version.length > 64) throw new Error("版本号超长");
  }
}

export function validateGitUrl(url: string): void {
  if (!url || !GIT_URL_RE.test(url)) throw new Error(`git URL 不合法（防注入白名单 https://… 或 git@host:path）：${JSON.stringify(url.slice(0, 100))}`);
}

/** 插件目录名净化：包名/URL 尾段 → [a-z0-9._-]（大写折叠；空串回落 plugin-<ts>） */
export function sanitizePluginName(raw: string): string {
  const s = String(raw ?? "").toLowerCase().replace(/[^a-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "").slice(0, 64);
  if (!s || s.startsWith(".")) return `plugin-${Date.now().toString(36)}`;
  if (s === "manifest.json") return "manifest-json";
  return s;
}

// ---------- 静态工具清单扫描（安装确认预览；「读其 registerTool 元数据或 SKILL 式描述」） ----------
export function scanDeclaredTools(dir: string): { tools: string[]; sensitive: string[]; scanned: number } {
  const tools = new Set<string>();
  const sensitive = new Set<string>();
  let scanned = 0;
  const walk = (d: string, depth: number): void => {
    if (depth > 4) return; // 不下钻 node_modules
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name.startsWith(".")) continue;
        walk(full, depth + 1);
      } else if (/\.(ts|js|mts|mjs)$/.test(e.name) || e.name === "SKILL.md" || e.name === "README.md") {
        scanned++;
        let text = "";
        try { text = readFileSync(full, "utf8").slice(0, 400_000); } catch { continue; }
        // registerTool({name:"x"}) / registerTool("x") 两种形态（各一条直白正则，静态扫描宁可漏不误报）
        for (const m of text.matchAll(/registerTool\(\s*\{[^}]{0,300}?name:\s*["'`]([A-Za-z0-9_.-]+)["'`]/g)) tools.add(m[1]);
        for (const m of text.matchAll(/registerTool\(\s*["'`]([A-Za-z0-9_.-]+)["'`]/g)) tools.add(m[1]);
        // SKILL 式描述：frontmatter name:
        if (e.name === "SKILL.md") {
          const fm = /^---\s*\n([\s\S]*?)\n---/.exec(text);
          const nameLine = fm?.[1].match(/^name:\s*([^\s]+)$/m);
          if (nameLine) tools.add(nameLine[1]);
        }
        // 敏感权限面（供应链风险预览，给人看不是拦截）
        if (/\b(child_process|execSync|spawnSync|\.spawn\(|execFile)/.test(text)) sensitive.add("process 执行");
        if (/\b(bash|safe_bash)\b/.test(text)) sensitive.add("bash 工具");
        if (/\bdbx(_|Tools|Call|http)/.test(text)) sensitive.add("dbx 数据库");
        if (/process\.env\.[A-Z_]*(TOKEN|SECRET|PASSWORD|KEY)/.test(text)) sensitive.add("凭据读取");
      }
    }
  };
  walk(dir, 0);
  return { tools: [...tools].slice(0, 50), sensitive: [...sensitive], scanned };
}

// ---------- 入口探测 ----------
const ENTRY_CANDIDATES = ["extension.ts", "index.ts", "main.ts", "src/extension.ts", "src/index.ts", "extension.js", "index.js", "main.js", "src/index.js"];

export function detectEntry(dir: string): string {
  for (const c of ENTRY_CANDIDATES) if (existsSync(join(dir, c))) return c;
  // package.json main/module 兜底（npm 装的包）
  try {
    const pj = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const main = pj.main ?? pj.module;
    if (typeof main === "string" && main && existsSync(join(dir, main))) return main;
  } catch { /* 无 package.json */ }
  const files = (() => { try { return readdirSync(dir).filter((f) => /\.(ts|js|mjs)$/.test(f)); } catch { return []; } })();
  if (files.length === 1) return files[0];
  throw new Error(`未找到插件入口（试过 ${ENTRY_CANDIDATES.join("、")} 与 package.json main）——目录内容：${files.slice(0, 8).join("、") || "空"}`);
}

// ---------- 进程执行（可注入替身：单测不连网络不装真包） ----------
export interface PluginDeps {
  run?: (cmd: string, args: string[], cwd: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}
const defaultRun = (cmd: string, args: string[], cwd: string): Promise<void> =>
  new Promise((res, rej) => execFile(cmd, args, { cwd, encoding: "utf8", timeout: 600_000, maxBuffer: 64 * 1024 * 1024 }, (err) => err ? rej(new Error(`${cmd} ${args.join(" ")} 失败：${String((err as any).stderr ?? err.message).slice(0, 300)}`)) : res()));

/** npm 通道装完后的入口/版本读取：node_modules/<pkg>/package.json */
function npmEntry(target: string, pkg: string): { entry: string; version?: string } {
  const pkgDir = join(target, "node_modules", ...pkg.split("/"));
  const pjPath = join(pkgDir, "package.json");
  if (!existsSync(pjPath)) throw new Error(`安装完成但未找到 ${pkg}/package.json（包内容与预期不符）`);
  const pj = JSON.parse(readFileSync(pjPath, "utf8"));
  const main = pj.main ?? pj.module;
  const rel = typeof main === "string" && main && existsSync(join(pkgDir, main)) ? join("node_modules", pkg, main) : join("node_modules", pkg, detectEntry(pkgDir));
  return { entry: rel, version: typeof pj.version === "string" ? pj.version : undefined };
}

export interface InstallResult extends PluginManifestEntry { sensitive: string[]; scanned: number; target: string }

/** 安装（三通道）：动态区落盘 + manifest 登记。不写 mcp[]/不动会话——路由层负责（依赖注入防环） */
/**
 * 安装/升级插件用的 bun 可执行文件。launchd 托管的内核 PATH 不含 ~/.bun/bin，按名字找 bun 会 ENOENT
 * （实测：Executable not found in $PATH: "bun"）。优先显式配置 PI_PLUGIN_BUN；其次内核自身的 bun（process.execPath）；
 * 内核被打包成独立可执行文件时 execPath 不是 bun，则回落 ~/.bun/bin/bun，最后才按名字找。
 */
const BUN_BIN: string = process.env.PI_PLUGIN_BUN
  ?? (process.execPath.split("/").pop() === "bun" ? process.execPath : undefined)
  ?? (existsSync(join(process.env.HOME ?? "", ".bun", "bin", "bun")) ? join(process.env.HOME ?? "", ".bun", "bin", "bun") : "bun");
export async function installPlugin(source: string, opts?: { name?: string; deps?: PluginDeps }): Promise<InstallResult> {
  const deps = opts?.deps ?? {};
  const run = deps.run ?? defaultRun;
  const now = deps.now ?? (() => new Date());
  const parsed = parseSource(source);
  const rawName = opts?.name ?? (parsed.channel === "npm" ? parsed.pkg : parsed.channel === "git" ? parsed.url.split("/").pop()!.replace(/\.git$/, "") : pathResolve(parsed.dir).split("/").pop()!);
  const name = sanitizePluginName(rawName);
  const target = join(DYN_DIR, name);
  // path 来源即目标（动态区内自拷贝）→ 先拒（比「已存在」更明确；装自己永远不成立）
  if (parsed.channel === "path" && pathResolve(parsed.dir) === pathResolve(target)) throw new Error("path 来源不能在动态区内（源=目标自拷贝）；请放到其它目录后安装");
  const manifest = loadManifest();
  if (manifest.plugins.some((p) => p.name === name) || existsSync(target)) throw new Error(`插件 ${name} 已存在（升级请用 POST /plugins/upgrade，重装先卸载）`);
  mkdirSync(target, { recursive: true });
  let entry = "";
  let version: string | undefined;
  try {
    if (parsed.channel === "npm") {
      // --ignore-scripts 禁 postinstall（供应链闸门）；参数数组执行无 shell 注入面
      await run(BUN_BIN, ["add", "--ignore-scripts", "--no-bin-links", `${parsed.pkg}@${parsed.version ?? "latest"}`], target);
      const r = npmEntry(target, parsed.pkg);
      entry = r.entry; version = r.version;
    } else if (parsed.channel === "git") {
      rmSync(target, { recursive: true, force: true });
      await run("git", ["clone", "--depth", "1", parsed.url, target], DYN_DIR);
      entry = detectEntry(target);
      try { version = (await new Promise<string>((res, rej) => execFile("git", ["rev-parse", "--short", "HEAD"], { cwd: target, encoding: "utf8", timeout: 15_000 }, (e, out) => e ? rej(e) : res(String(out).trim())))).slice(0, 12); } catch { version = undefined; }
    } else {
      const src = pathResolve(parsed.dir);
      if (!existsSync(src) || !statSync(src).isDirectory()) throw new Error(`本地路径不存在或不是目录：${parsed.dir}`);
      if (!src.startsWith(pathResolve(DYN_DIR + "-") + "/") && src.startsWith(pathResolve(DYN_DIR))) throw new Error("path 来源不能在动态区内（源=目标自拷贝）；请放到其它目录后安装");
      rmSync(target, { recursive: true, force: true });
      cpSync(src, target, { recursive: true });
      entry = detectEntry(target);
    }
    // npm 插件的真身在 node_modules/<pkg>（scanDeclaredTools 刻意跳过 node_modules 防误扫传递依赖）；
    // git/path 插件扫目标根。扫描不到 = tools 空清单（授权照可进行，但模型侧无工具可见）。
    const scanRoot = parsed.channel === "npm" ? join(target, "node_modules", ...parsed.pkg.split("/")) : target;
    const scan = scanDeclaredTools(scanRoot);
    const item: PluginManifestEntry = {
      name, source: String(source), channel: parsed.channel, ...(version ? { version } : {}),
      ...(parsed.channel === "npm" ? { pkg: parsed.pkg } : {}),
      entry, tools: scan.tools, grantedRoles: [], enabled: true,
      installedAt: now().toISOString(),
    };
    manifest.plugins.push(item);
    saveManifest(manifest);
    return { ...item, sensitive: scan.sensitive, scanned: scan.scanned, target };
  } catch (e: any) {
    // 失败回滚：半截安装不留在动态区（manifest 未登记，目录删掉重来即可）
    try { rmSync(target, { recursive: true, force: true }); } catch {}
    throw e;
  }
}

/** 升级：npm → 重装 latest；git → 重新 clone；path → 重新拷贝。工具清单重扫、版本/时间刷新。 */
export async function upgradePlugin(name: string, opts?: { deps?: PluginDeps }): Promise<PluginManifestEntry & { sensitive: string[] }> {
  const deps = opts?.deps ?? {};
  const run = deps.run ?? defaultRun;
  const now = deps.now ?? (() => new Date());
  const manifest = loadManifest();
  const hit = manifest.plugins.find((p) => p.name === name);
  if (!hit) throw new Error(`未知插件 ${name}（动态区只管理 manifest 登记过的插件）`);
  const target = join(DYN_DIR, name);
  let version: string | undefined = hit.version;
  if (hit.channel === "npm") {
    if (!hit.pkg) throw new Error(`插件 ${name} 缺 pkg 记录（manifest 損坏），请卸载后重装`);
    await run(BUN_BIN, ["add", "--ignore-scripts", "--no-bin-links", `${hit.pkg}@latest`], target);
    const r = npmEntry(target, hit.pkg);
    hit.entry = r.entry; version = r.version;
  } else if (hit.channel === "git") {
    rmSync(target, { recursive: true, force: true });
    await run("git", ["clone", "--depth", "1", hit.source.replace(/^git:/, ""), target], DYN_DIR);
    hit.entry = detectEntry(target);
    try { version = (await new Promise<string>((res, rej) => execFile("git", ["rev-parse", "--short", "HEAD"], { cwd: target, encoding: "utf8", timeout: 15_000 }, (e, out) => e ? rej(e) : res(String(out).trim())))).slice(0, 12); } catch {}
  } else {
    const src = pathResolve(hit.source.replace(/^path:/, ""));
    if (!existsSync(src)) throw new Error(`原始本地路径已不存在：${hit.source}`);
    rmSync(target, { recursive: true, force: true });
    cpSync(src, target, { recursive: true });
    hit.entry = detectEntry(target);
  }
  const scanRoot = hit.channel === "npm" && hit.pkg ? join(target, "node_modules", ...hit.pkg.split("/")) : target;
  const scan = scanDeclaredTools(scanRoot);
  hit.tools = scan.tools;
  hit.version = version;
  hit.updatedAt = now().toISOString();
  saveManifest(manifest);
  return { ...hit, sensitive: scan.sensitive };
}

/** 卸载：动态区目录删除 + manifest 摘除。mcp[] 摘除与会话标脏由路由层做（跨工作区文件操作注入进来） */
export function uninstallPlugin(name: string): PluginManifestEntry {
  const manifest = loadManifest();
  const i = manifest.plugins.findIndex((p) => p.name === name);
  if (i < 0) throw new Error(`未知插件 ${name}`);
  const [hit] = manifest.plugins.splice(i, 1);
  try { rmSync(join(DYN_DIR, name), { recursive: true, force: true }); } catch (e) { console.error(`[plugins] 目录清理失败（manifest 已摘）：${(e as Error).message}`); }
  saveManifest(manifest);
  return hit;
}

/** 工具名 → 拥有它的角色清单（roles.json tools 白名单扫描，授权状态展示的真源） */
export function effectiveRolesFor(toolNames: string[], roles?: Record<string, { tools?: unknown }>): string[] {
  const wanted = new Set(toolNames);
  const src = roles ?? (() => { try { const all = JSON.parse(readFileSync(join(WF_ROOT, "roles.json"), "utf8")); return all.roles ?? all; } catch { return {}; } })();
  const out: string[] = [];
  for (const [roleName, role] of Object.entries(src ?? {})) {
    const tools = (role as { tools?: unknown })?.tools;
    if (!Array.isArray(tools)) continue;
    if (tools.some((x) => typeof x === "string" && wanted.has(x))) out.push(roleName);
  }
  return out;
}

/** 授权绑定：manifest.grantedRoles 更新 + 工具名合入角色 tools 白名单（沿用现有机制，同 roles.json 真源）。
 * 返回实际改动过的角色（路由层据此标脏会话）。 */
export function authorizePlugin(name: string, roles: string[]): { entry: PluginManifestEntry; merged: string[] } {
  const manifest = loadManifest();
  const hit = manifest.plugins.find((p) => p.name === name);
  if (!hit) throw new Error(`未知插件 ${name}`);
  const all = (() => { try { return JSON.parse(readFileSync(join(WF_ROOT, "roles.json"), "utf8")); } catch { return {} as Record<string, any>; } })();
  const store = (all.roles ?? all) as Record<string, { tools?: unknown }>;
  const merged: string[] = [];
  for (const r of roles) {
    if (!(r in store)) throw new Error(`未知角色 ${r}（roles.json）——授权只绑已存在角色`);
    const role = store[r];
    const tools = Array.isArray(role.tools) ? role.tools : [];
    let changed = false;
    for (const t of hit.tools) if (!tools.some((x) => (typeof x === "string" ? x : (x as any)?.name) === t)) { tools.push(t); changed = true; }
    if (!hit.tools.length) { /* 工具清单为空（静态扫描没扫到）：授权角色记录照写，白名单不动 */ }
    if (changed) { role.tools = tools; merged.push(r); }
  }
  const out = all.roles ? { ...all, roles: store } : store;
  mkdirSync(dirname(join(WF_ROOT, "roles.json")), { recursive: true });
  writeFileSync(join(WF_ROOT, "roles.json"), JSON.stringify(out, null, 1) + "\n");
  hit.grantedRoles = [...roles];
  saveManifest(manifest);
  return { entry: hit, merged };
}

// ---------- 升级检测（每周定时；只提醒不自动升） ----------
export interface PluginUpdateInfo { name: string; pkg: string; installed?: string; latest?: string; updateAvailable: boolean; error?: string }

/** 简版版本比较：点分数字逐段比；非数字段按字符串不等即视为有更新（保守提醒） */
export function isNewerVersion(installed: string | undefined, latest: string | undefined): boolean {
  if (!latest) return false;
  if (!installed) return true;
  const a = String(installed).split("."), b = String(latest).split(".");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = Number(a[i]), y = Number(b[i]);
    if (Number.isFinite(x) && Number.isFinite(y)) { if (x !== y) return y > x; continue; }
    if (String(a[i] ?? "") !== String(b[i] ?? "")) return true; // tag/range 形态：不同即提醒
  }
  return false;
}

export async function checkPluginUpdates(manifest?: PluginManifest, deps?: PluginDeps): Promise<PluginUpdateInfo[]> {
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const m = manifest ?? loadManifest();
  const out: PluginUpdateInfo[] = [];
  for (const p of m.plugins) {
    if (p.channel !== "npm" || !p.pkg) continue; // git/path 来源无 registry 可查，跳过（不误报）
    try {
      const r = await fetchImpl(`${NPM_REGISTRY}/${encodeURIComponent(p.pkg).replace(/%40/, "@")}`, { signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } });
      if (!r.ok) { out.push({ name: p.name, pkg: p.pkg, installed: p.version, updateAvailable: false, error: `registry HTTP ${r.status}` }); continue; }
      const data = await r.json() as { "dist-tags"?: Record<string, string> };
      const latest = data?.["dist-tags"]?.latest;
      out.push({ name: p.name, pkg: p.pkg, installed: p.version, latest, updateAvailable: isNewerVersion(p.version, latest) });
    } catch (e: any) {
      out.push({ name: p.name, pkg: p.pkg, installed: p.version, updateAvailable: false, error: String(e?.message ?? e).slice(0, 120) });
    }
  }
  return out;
}
