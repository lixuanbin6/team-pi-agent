// main.ts — Pi Desk 主进程：单实例锁 → 托盘 → 配置缺失走向导窗 → agent-core 生命周期 → 原生确认卡
import { app, BrowserWindow, Tray, Menu, dialog, ipcMain, nativeImage, shell } from "electron";
import * as path from "node:path";
import { homedir } from "node:os";
import * as fs from "node:fs";
import { setConfirmHook } from "./tools";
import { runRunner } from "./runner-protocol";
import { runLocalTask } from "./agent-loop";
import { ensureTicketWorkspace, ensureProjectReady, fetchProjectMeta } from "./workspace-ready";
import { existsSync, readFileSync as rfs, mkdirSync as mkd } from "node:fs";

const HERE = __dirname;
const CONFIG_FILE = () => {
  const legacy = path.join(process.env.HOME ?? "", ".pi-runner", "config.json"); // setup.sh 装过的迁移来源
  const mine = path.join(app.getPath("userData"), "config.json");
  try {
    if (!fs.existsSync(mine) && fs.existsSync(legacy)) fs.copyFileSync(legacy, mine);
  } catch { /* 迁移失败不阻断 */ }
  return mine;
};
const readConfig = (): { TEAM_PI_CENTER_URL?: string; AGENT_RUNNER_NAME?: string; AGENT_RUNNER_OPERATOR_TOKEN?: string; AGENT_RUNNER_POLL_MS?: string } | null => {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE(), "utf8")); } catch { return null; }
};
const writeConfig = (cfg: Record<string, string>) => {
  fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
  fs.writeFileSync(CONFIG_FILE(), JSON.stringify(cfg, null, 2));
  try { fs.chmodSync(CONFIG_FILE(), 0o600); } catch { /* chmod 失败不阻断 */ }
};

let tray: Tray | null = null;
let win: BrowserWindow | null = null;
let agentRunning = false;
let agentStatus: "offline" | "online" | "error" = "offline";
let currentRunnerId = "";
let stopAgent = () => {};
let autoStart = false; // C-3：开机自启（托盘菜单可切换）
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let agentRetryMs = 10_000; // 断线重连退避（10s 起，翻倍至 60s 封顶；成功后重置）

const sendState = () => {
  const cfg = readConfig();
  win?.webContents.send("desk:state", {
    configured: Boolean(cfg?.TEAM_PI_CENTER_URL && cfg?.AGENT_RUNNER_OPERATOR_TOKEN),
    status: agentStatus,
    center: cfg?.TEAM_PI_CENTER_URL ?? "",
    name: cfg?.AGENT_RUNNER_NAME ?? "",
  });
};

const setStatus = (s: typeof agentStatus) => { agentStatus = s; sendState(); updateTray(); if (s === "online") agentRetryMs = 10_000; };

// ---------- C-2 升级检查：中心 manifest 比对本地版本，有新版 dialog 提示 + 下载 ----------
async function checkUpdate() {
  const cfg = readConfig();
  if (!cfg?.TEAM_PI_CENTER_URL) return;
  try {
    const res = await fetch(`${cfg.TEAM_PI_CENTER_URL}/client/manifest`);
    if (!res.ok) return;
    const m = await res.json() as { version: string; notes?: string; files?: Record<string, string> };
    // 平台+架构键（manifest.files 键）：darwin-arm64/darwin-x64/win-x64/win-arm64
    const platform = `${process.platform}-${process.arch}`; // darwin-arm64 / darwin-x64 / win32-x64 / win32-arm64
    const platKey = platform.replace("win32", "win");
    const file = m.files?.[platKey];
    if (!file || m.version <= app.getVersion()) return;
    const r = await dialog.showMessageBox({
      type: "info",
      buttons: ["下载新版本", "稍后再说"],
      defaultId: 0,
      title: "Pi Desk 有新版本",
      message: `新版本 v${m.version} 可用（当前 v${app.getVersion()}）`,
      detail: m.notes ?? "含稳定性与功能更新。",
    });
    if (r.response === 0 && file) {
      // 一键自升级：下载 dmg → 挂载 → 替换 /Applications → 清 quarantine → 提示重启
      // （客户端经 fetch+fs 下载的文件不带 quarantine；替换后主动清一次防传播——彻底消灭「已损坏，无法打开」）
      const url = `${cfg.TEAM_PI_CENTER_URL}/client/download/${file}`;
      const dmgPath = path.join(app.getPath("downloads"), file);
      const buf = Buffer.from(await (await fetch(url)).arrayBuffer());
      fs.writeFileSync(dmgPath, buf);
      const { execSync } = require("node:child_process");
      const appPath = "/Applications/Pi Desk.app";
      const mnt = "/tmp/pi-desk-upgrade";
      let replaced = false;
      try {
        execSync(`hdiutil detach ${mnt} -quiet 2>/dev/null; rm -rf ${mnt} && mkdir -p ${mnt} && hdiutil attach "${dmgPath}" -nobrowse -mountpoint ${mnt} -quiet`);
        execSync(`rm -rf "${appPath}" && cp -R "${mnt}/Pi Desk.app" "${appPath}" && hdiutil detach ${mnt} -quiet`);
        execSync(`xattr -dr com.apple.quarantine "${appPath}" 2>/dev/null || true`);
        replaced = fs.existsSync(path.join(appPath, "Contents", "Info.plist"));
      } catch (e) {
        // 自动替换失败（权限/挂载）：退回手动路径——打开下载目录让用户自己拖
        shell.openPath(path.dirname(dmgPath));
        dialog.showMessageBox({ type: "info", buttons: ["好"], message: `新版本已下载到：${dmgPath}`, detail: `自动替换未完成（${(e as Error).message.slice(0, 80)}）——打开 dmg 拖入应用程序目录即可。` });
      }
      if (replaced) {
        const rr = await dialog.showMessageBox({ type: "info", buttons: ["立即重启", "稍后"], defaultId: 0, title: "升级完成", message: `已升级到 v${m.version}`, detail: "重启 Pi Desk 后生效。" });
        if (rr.response === 0) { agentRunning = false; app.relaunch(); app.quit(); }
      }
    }
  } catch { /* 升级检查失败静默（中心不可达/未发布版） */ }
}

// ---------- 原生确认卡（替代终端 y/n——写类工具放行/拒绝） ----------
setConfirmHook(async (tool, args, summary) => {
  const parent = win && !win.isDestroyed() ? win : undefined;
  const r = await dialog.showMessageBox(parent as BrowserWindow, {
    type: "question",
    buttons: ["放行", "拒绝"],
    defaultId: 1, // 安全默认：回车=拒绝
    cancelId: 1,
    title: "本机执行确认",
    message: `允许执行 ${tool}？`,
    detail: summary,
  });
  const allow = r.response === 0;
  fs.appendFileSync(path.join(app.getPath("userData"), "audit.log"),
    `${new Date().toISOString()} ${tool} ${allow ? "ALLOW" : "DENY"} ${summary}\n`);
  return allow;
});

// ---------- agent 生命周期 ----------
const configuredNow = () => {
  const c = readConfig();
  return Boolean(c?.TEAM_PI_CENTER_URL && c?.AGENT_RUNNER_OPERATOR_TOKEN);
};

// D-5 任务包处理器（独立函数——onTaskPackage 注入）
const onTaskPackageHandler = async (args: Record<string, unknown>): Promise<{ ok: boolean; result?: string; error?: string }> => {
  const apiKey = readModelKey();
  if (!apiKey) return { ok: false, error: "未配置我的模型 Key（菜单栏 → 我的模型 Key）" };
  // W-3 前置就绪：repo 不在 → 自动 clone；worktree 不在 → 自动 git worktree add（「读不到就自己拉代码」）
  const ticketId = String(args.ticketId ?? "");
  const cfgNow = readConfig();
  if (ticketId && cfgNow?.TEAM_PI_CENTER_URL) {
    const { loadState } = await import("./ticket-meta");
    const tm = loadState ? loadState(ticketId, cfgNow.TEAM_PI_CENTER_URL, cfgNow.AGENT_RUNNER_OPERATOR_TOKEN ?? "") : null;
    const project = String((args as Record<string, unknown>).project ?? tm?.project ?? "");
    if (project) {
      sendToRenderer("task:progress", `🔄 就绪检查（项目 ${project}）…`);
      const ready = await ensureTicketWorkspace(cfgNow.TEAM_PI_CENTER_URL, cfgNow.AGENT_RUNNER_OPERATOR_TOKEN ?? "", ticketId, project,
        (m) => sendToRenderer("task:progress", m),
        { legacyPath: typeof args.worktree === "string" ? args.worktree : undefined });
      if (!ready.ok) return { ok: false, error: ready.error ?? "工作区就绪失败" };
      (args as Record<string, unknown>).worktree = ready.dir;
    }
  }
  const instruction = String(args.instruction ?? `工单 ${args.ticketId} 进入 ${args.stage}`);
  const result = await runLocalTask({
    apiKey,
    model: process.env.MODEL_NAME,
    instruction: `工单 ${args.ticketId}（${args.stage}）：${instruction}`,
    worktree: typeof args.worktree === "string" ? args.worktree : undefined,
    onProgress: (m) => sendToRenderer("task:progress", m),
  });
  sendToRenderer("task:done", result);
  return { ok: result.ok, result: result.summary, error: result.ok ? undefined : result.summary };
};

const attemptAgent = (): void => {
  const cfg = readConfig();
  if (!cfg?.TEAM_PI_CENTER_URL || !cfg?.AGENT_RUNNER_OPERATOR_TOKEN) return;
  if (agentRunning) return;
  agentRunning = true;
  void runRunner({
    env: { ...process.env, ...cfg } as NodeJS.ProcessEnv,
    shouldStop: () => !agentRunning,
    onRegistered: (id: { runnerId: string }) => { currentRunnerId = id.runnerId; try { win?.webContents.send("desk:runner-id", id.runnerId); } catch {} },
    onTaskPackage: onTaskPackageHandler,
  }).catch((e) => {
    console.error("[pi-desk] agent 断开：", (e as Error)?.message ?? e, `→ ${Math.round(agentRetryMs / 1000)}s 后重连`);
    setStatus("error");
    if (!agentRunning) return;
    reconnectTimer = setTimeout(() => { if (agentRunning) attemptAgent(); }, agentRetryMs);
    agentRetryMs = Math.min(agentRetryMs * 2, 60_000);
  });
  setStatus("online");
};

const startAgent = () => {
  const cfg = readConfig();
  if (!cfg?.TEAM_PI_CENTER_URL || !cfg?.AGENT_RUNNER_OPERATOR_TOKEN) return false;
  if (agentRunning) return true;
  agentRunning = true;
  setStatus("offline");
  // GUI 启动的 process.env.PATH 是 launchd 缺省（无 homebrew）——主进程全局补全：
  // 能力探测（spawnSync which）与工具执行（grep/find/git 子进程）全部继承此 PATH
  process.env.PATH = `/opt/homebrew/bin:/usr/local/bin:/usr/local/sbin:${process.env.HOME}/.bun/bin:${process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin"}`;
  const env = { ...process.env, ...cfg } as NodeJS.ProcessEnv;
  void runRunner({
    env,
    shouldStop: () => !agentRunning,
    onRegistered: (id: { runnerId: string }) => { currentRunnerId = id.runnerId; try { win?.webContents.send("desk:runner-id", id.runnerId); } catch {} },
    onTaskPackage: onTaskPackageHandler,
    // poll 间隔由 env（AGENT_RUNNER_POLL_MS）控制；setup.sh 装过的 config 可能带——桌面交互场景同 5s
  }).catch((e) => {
    console.error("[pi-desk] agent 退出：", (e as Error)?.message ?? e, "→ 10s 后自动重连");
    setStatus("error");
    if (!agentRunning) return; // 用户主动退出/应用退出不再重连
    reconnectTimer = setTimeout(() => { if (agentRunning) { console.log("[pi-desk] 自动重连 agent…"); attemptAgent(); } }, agentRetryMs);
  });
  // runRunner 启动即报 online（首个 poll 失败由 onPollError 修正为 error 态）
  setTimeout(() => { if (agentRunning) setStatus("online"); }, 4000);
  return true;
};
const stopAgentFn = () => { agentRunning = false; stopAgent(); setStatus("offline"); };
stopAgent = () => {}; // shouldStop 轮询式退出，无强制句柄——占位保持接口

const restartAgent = () => { stopAgentFn(); setTimeout(() => startAgent(), 300); };

// ---------- 托盘 ----------
const updateTray = () => {
  const dot = agentStatus === "online" ? "🟢" : agentStatus === "error" ? "🔴" : "🟡";
  // 托盘 title 用 ♞（与 app 图标呼应）
  tray?.setToolTip(`Pi Desk（${agentStatus === "online" ? "在线" : agentStatus === "error" ? "出错" : "连接中"}）`);
};

const makeTray = () => {
  // 无图标资源时用空 image + title 兜底（C-3 换正式 Template 图标）
  tray = new Tray(nativeImage.createEmpty());
  autoStart = app.getLoginItemSettings().openAtLogin;
  const menu = Menu.buildFromTemplate([
    { label: `${dot()} Pi Desk`, enabled: false },
    { label: "打开 Pi Desk（工作台）", click: () => { makeWin(); } },
    { label: "显示窗口", click: () => { makeWin(); } },
    { type: "separator" },
    { label: "开机自启", type: "checkbox", checked: autoStart, click: (mi) => {
      app.setLoginItemSettings({ openAtLogin: mi.checked });
      autoStart = mi.checked;
    } },
    { type: "separator" },
    { label: "运行本地任务…", click: () => { makeWin(); win?.webContents.send("desk:ui-command", "open-task"); } },
    { label: "我的模型 Key…", click: () => { makeWin(); win?.webContents.send("desk:ui-command", "open-model"); } },
    { label: "准备项目…", click: () => { makeWin(); win?.webContents.send("desk:ui-command", "open-prepare"); } },
    { label: "关于与下载", click: () => { makeWin(); win?.webContents.send("desk:ui-command", "open-about"); } },
    { label: "检查更新", click: () => void checkUpdate() },
    { label: "退出", click: () => { agentRunning = false; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
};
const dot = () => agentStatus === "online" ? "🟢 在线" : agentStatus === "error" ? "🔴 出错" : "🟡 连接中";

// ---------- 窗口（向导 + 状态页同窗两态） ----------
const makeWin = () => {
  if (win && !win.isDestroyed()) { win.show(); return; }
  const cfg = readConfig();
  const configured = Boolean(cfg?.TEAM_PI_CENTER_URL && cfg?.AGENT_RUNNER_OPERATOR_TOKEN);
  win = new BrowserWindow({
    width: 1440, height: 900, // 完整工作界面（看板是主舞台）
    title: configured ? "Pi Desk · 本机工作台（lixb）" : "Pi Desk · 初始化",
    webPreferences: { preload: path.join(HERE, "preload.js"), contextIsolation: true, nodeIntegration: false },
  });
  if (configured && cfg?.TEAM_PI_CENTER_URL) {
    // 客户端即产品：主窗 = 完整看板（内嵌 WebView），token 预注入 localStorage 免登录——打开即用，不再开浏览器网址
    const board = cfg.TEAM_PI_CENTER_URL + "/ui/";
    win.loadURL(board).then(() => {
      if (!win || win.isDestroyed()) return;
      return win.webContents.executeJavaScript(
        `localStorage.setItem("pi:auth-token", ${JSON.stringify(cfg!.AGENT_RUNNER_OPERATOR_TOKEN)});` +
        `localStorage.setItem("pi:auth-name", ${JSON.stringify(cfg!.AGENT_RUNNER_NAME ?? "desk")});` +
        `location.reload();`
      );
    }).catch(() => { /* 中心不可达时看板自带 401 页/重试 */ });
    win.webContents.on("did-fail-load", () => {
      // 中心不可达：落回本地设置页（向导/状态），可重配中心地址
      win?.loadFile(path.join(HERE, "renderer", "index.html"));
    });
  } else {
    win.loadFile(path.join(HERE, "renderer", "index.html")); // 未配置：向导
  }
  win.on("close", (e) => { // 关窗=最小到托盘（常驻语义）；托盘菜单退出才真退
    if ((app as unknown as { quitting?: boolean }).quitting) return;
    e.preventDefault(); win?.hide();
  });
};

// ---------- IPC ----------
ipcMain.handle("desk:getRunnerId", () => ({ runnerId: currentRunnerId }));
ipcMain.handle("desk:getState", () => {
  const cfg = readConfig();
  return {
    configured: Boolean(cfg?.TEAM_PI_CENTER_URL && cfg?.AGENT_RUNNER_OPERATOR_TOKEN),
    status: agentStatus,
    center: cfg?.TEAM_PI_CENTER_URL ?? "",
    name: cfg?.AGENT_RUNNER_NAME ?? "",
  };
});
// D-4 登录接用户层：密码模式先经中心 /auth/login 换会话 token（30 天）再写配置；
// token 模式（兼容迁移期：老 operator token / 已有会话 token 直填）原样写。
ipcMain.handle("desk:connect", async (_e, cfg: { center: string; name?: string; password?: string; token?: string }) => {
  const center = cfg.center.trim().replace(/\/+$/, "");
  const name = (cfg.name ?? "").trim() || "my-runner";
  let token = (cfg.token ?? "").trim();
  if (!token && cfg.password) {
    // 密码 → 会话 token（中心 /auth/login）
    try {
      const res = await fetch(`${center}/auth/login`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: cfg.name?.trim() || undefined, password: cfg.password }),
      });
      const body = (await res.json()) as { name?: string; token?: string; error?: string };
      if (!res.ok || !body.token) return { ok: false, error: body.error ?? `登录失败（${res.status}）` };
      token = body.token;
    } catch (e) {
      return { ok: false, error: `无法连接中心：${(e as Error).message}` };
    }
  }
  if (!token) return { ok: false, error: "缺少凭据（密码或 token）" };
  const prev = readConfig() ?? {};
  writeConfig({
    TEAM_PI_CENTER_URL: center,
    AGENT_RUNNER_OPERATOR_TOKEN: token,
    AGENT_RUNNER_NAME: name,
    AGENT_RUNNER_POLL_MS: prev.AGENT_RUNNER_POLL_MS ?? "5000",
  });
  restartAgent();
  sendState();
  return { ok: true };
});
ipcMain.handle("desk:openBoard", () => { makeWin(); }); // 主窗即看板（中心单一真相源 + token 免登录）

// ---------- W-3 准备项目（手动预拉取：睡前挂着 clone 大仓库） ----------
ipcMain.handle("desk:prepareProject", async (_e, project: string) => {
  const c = readConfig();
  if (!c?.TEAM_PI_CENTER_URL) return { ok: false, error: "未配置中心" };
  sendToRenderer("task:progress", `🔄 准备项目 ${project}…`);
  const meta = await fetchProjectMeta(c.TEAM_PI_CENTER_URL, c.AGENT_RUNNER_OPERATOR_TOKEN ?? "", String(project));
  if (!meta) return { ok: false, error: `中心无项目 ${project}` };
  const r = await ensureProjectReady(meta, (m) => sendToRenderer("task:progress", m));
  return r;
});
ipcMain.handle("desk:listProjects", async () => {
  const c = readConfig();
  if (!c?.TEAM_PI_CENTER_URL) return { list: [] };
  try {
    const res = await fetch(`${c.TEAM_PI_CENTER_URL}/workspaces`, { headers: { authorization: `Bearer ${c.AGENT_RUNNER_OPERATOR_TOKEN}` } });
    const d = (await res.json()) as { list?: { name: string; runnerMode?: boolean }[] };
    return { list: (d.list ?? []).filter((w) => w.runnerMode) };
  } catch { return { list: [] }; }
});

// ---------- P-2 本机能力（contextBridge 注入——客户端能力，非本地伪装服务） ----------
ipcMain.handle("desk:browseLocal", (_e, dir?: string) => {
  const target = (dir && String(dir).trim()) || "~";
  const abs = target === "~" ? homedir() : target.startsWith("~/") ? path.join(homedir(), target.slice(2)) : target;
  try {
    const entries = require("node:fs").readdirSync(abs, { withFileTypes: true })
      .filter((d: any) => d.isDirectory())
      .map((d: any) => ({ dir: true, name: d.name }))
      .sort((a: any, b: any) => a.name.localeCompare(b.name));
    return { ok: true, path: abs, entries };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
});
ipcMain.handle("desk:createProjectDir", (_e, input: { name: string; localPath?: string }) => {
  const name = String(input?.name ?? "").trim();
  if (!/^[a-zA-Z0-9][\w.-]*$/.test(name)) return { ok: false, error: "项目名非法" };
  const dir = (input?.localPath ?? "").trim() || path.join(homedir(), "pi-projects", name);
  try {
    require("node:fs").mkdirSync(dir, { recursive: true });
    const ws = JSON.stringify({ name, mode: "runner", ...(input?.localPath ? { localPath: dir } : {}) }, null, 2);
    require("node:fs").writeFileSync(path.join(dir, "workspace.json"), ws);
    return { ok: true, dir };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
});


// ---------- D-4 关于/下载更新页 IPC ----------
ipcMain.handle("desk:getVersion", () => ({ version: app.getVersion(), platform: process.platform, arch: process.arch }));
ipcMain.handle("desk:checkUpdate", async () => { await checkUpdate(); return { triggered: true }; });
ipcMain.handle("desk:getManifest", async () => {
  const c = readConfig();
  if (!c?.TEAM_PI_CENTER_URL) return { error: "未配置中心地址" };
  try {
    const res = await fetch(`${c.TEAM_PI_CENTER_URL}/client/manifest`);
    if (!res.ok) return { error: `中心无发布版本（${res.status}）` };
    return await res.json();
  } catch (e) { return { error: (e as Error).message }; }
});

// ---------- D-5 我的模型 Key（safeStorage 加密存 userData）+ 本地任务循环 ----------
const MODEL_KEY_FILE = () => path.join(app.getPath("userData"), "model-key.enc");
function readModelKey(): string | null {
  try {
    if (fs.existsSync(MODEL_KEY_FILE())) {
      const dec = require("electron").safeStorage.decryptString(Buffer.from(fs.readFileSync(MODEL_KEY_FILE(), "utf8"), "base64"));
      return dec.toString("utf8");
    }
  } catch { /* 解密失败走兜底 */ }
  // 兜底：本机已有的智谱凭据（~/.pi/agent/auth.json zai.key）——零配置开箱即用（key 本来就在本机）
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(process.env.HOME ?? "", ".pi", "agent", "auth.json"), "utf8")) as { zai?: { key?: string } };
    return auth.zai?.key ?? null;
  } catch { return null; }
}
function writeModelKey(key: string): void {
  fs.mkdirSync(app.getPath("userData"), { recursive: true });
  const enc = require("electron").safeStorage.encryptString(key);
  fs.writeFileSync(MODEL_KEY_FILE(), enc.toString("base64"));
}

ipcMain.handle("desk:getModelKey", () => { const k = readModelKey(); return { has: Boolean(k), masked: k ? k.slice(0, 4) + "****" + k.slice(-4) : null }; });
ipcMain.handle("desk:setModelKey", (_e, key: string) => {
  writeModelKey(String(key).trim());
  return { ok: true };
});
ipcMain.handle("desk:runLocalTask", async (_e, input: { instruction: string; worktree?: string }) => {
  const key = readModelKey();
  if (!key) return { ok: false, summary: "请先在「我的模型 Key」配置你的 GLM API Key", rounds: 0 };
  const result = await runLocalTask({ apiKey: key, instruction: input.instruction, worktree: input.worktree, onProgress: (m) => sendToRenderer(`task:progress`, m) });
  return result;
});
function sendToRenderer(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// ---------- 生命周期 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); } else {
  app.on("second-instance", () => { makeWin(); });
  app.whenReady().then(() => {
    makeTray();
    const started = startAgent(); // 有配置即常驻启动
    makeWin(); // 无配置时是向导；有配置时是状态页（可最小化）
    if (started && configuredNow()) win.show(); // 已配置：主窗=完整看板，打开即用
    void checkUpdate(); // C-2：启动时检查升级（静默，仅新版弹窗）
    setInterval(checkUpdate, 6 * 60 * 60 * 1000); // 每 6h 再查一次
    app.on("activate", () => makeWin());
  });
  app.on("before-quit", () => { (app as unknown as { quitting?: boolean }).quitting = true; agentRunning = false; });
  app.on("window-all-closed", () => { /* 常驻语义：不退出 */ });
}
