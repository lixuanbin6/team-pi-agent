// team-pi-agent 桌面版：自带 kernel 二进制。端口守卫/崩溃 respawn/splash/日志见 docs/DESIGN-v6.2.md 第 9 节。
const { app, BrowserWindow, shell, dialog } = require("electron");
const { spawn } = require("node:child_process");
const { appendFileSync, existsSync, mkdirSync, copyFileSync, readdirSync } = require("node:fs");
const { join } = require("node:path");
const net = require("node:net");
const os = require("node:os");

const PORTS = [9800, 9801, 9802, 9803]; // ponytail: 固定口起顺延 4 个，够单机
const RES = process.resourcesPath;
const RES_DIR = existsSync(join(RES, "kernel")) ? RES : join(__dirname, "../dist/app-resources"); // dev: build 脚本先铺这里
const WF_ROOT = join(os.homedir(), ".pi/workspaces/pi-workflows");
const LOG_FILE = join(os.homedir(), ".pi/agent/logs/desktop.log");

let kernelChild = null;
let win = null;
let splash = null;
let userQuit = false;
let respawnAttempts = 0;
let loadRetries = 0;

// ---- 日志：远程排障唯一入口（kernel stdout 也进这里）----
const log = (msg) => { try { appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`); } catch {} };

// ---- 端口守卫：区分「我们的 kernel 在跑」vs「别人占着」。fetch 必须带超时——占位进程 listen 不响应会无限挂起（实测挂 51s）----
const isOurKernel = async (port) => {
  try { const r = await fetch(`http://127.0.0.1:${port}/state`, { signal: AbortSignal.timeout(1500) }); if (!r.ok) return false; const j = await r.json(); return j && typeof j === "object" && "gates" in j && "tickets" in j; } catch { return false; }
};
const portFree = (port) => new Promise((res) => { const s = net.createServer(); s.once("error", () => res(false)); s.once("listening", () => s.close(() => res(true))); s.listen(port); });

// ---- splash：无框小窗，kernel 就绪再开主窗 ----
const SPLASH_HTML = `data:text/html,${encodeURIComponent(`<html><body style="margin:0;background:#141517;color:#e8e8e8;font-family:system-ui;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px"><div style="font-size:36px">π</div><div id="s" style="color:#9a9a9a;font-size:13px">启动内核…</div></body></html>`)}`;
const setSplash = (msg) => { try { splash?.webContents?.executeJavaScript(`document.getElementById('s').textContent=${JSON.stringify(msg)}`).catch(() => {}); } catch {} };

const showSplash = () => {
  splash = new BrowserWindow({ width: 380, height: 240, frame: false, resizable: false, backgroundColor: "#141517" });
  splash.loadURL(SPLASH_HTML);
  splash.on("closed", () => { splash = null; });
};

// ---- kernel sidecar：spawn + stdout 落日志 + 崩溃自动 respawn（最多 5 次）----
const isWin = process.platform === "win32";
function spawnKernel(port) {
  const bin = join(RES_DIR, isWin ? "kernel.exe" : "kernel");
  const child = spawn(bin, [], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TEAM_PI_PORT: String(port), TEAM_PI_UI_ROOT: join(RES_DIR, "ui") } });
  log(`[kernel] spawn pid=${child.pid} port=${port}`);
  child.stdout.on("data", (d) => String(d).trim().split("\n").forEach((l) => l && log(`[kernel] ${l}`)));
  child.stderr.on("data", (d) => String(d).trim().split("\n").forEach((l) => l && log(`[kernel:err] ${l}`)));
  child.on("exit", (code) => {
    log(`[kernel] exit code=${code} userQuit=${userQuit} respawn=${respawnAttempts}/5`);
    if (userQuit || kernelChild !== child) return;
    if (respawnAttempts++ >= 5) { dialog.showErrorBox("Team Pi", `内核反复崩溃（已重试 5 次，最后退出码 ${code}）。日志：${LOG_FILE}`); app.quit(); return; }
    setTimeout(() => { if (!userQuit && kernelChild === child) kernelChild = spawnKernel(port); }, 2000);
  });
  return child;
}

const waitUi = async (port, deadline = Date.now() + 60_000) => {
  while (Date.now() < deadline) { try { const r = await fetch(`http://127.0.0.1:${port}/ui/`, { signal: AbortSignal.timeout(2000) }); if (r.ok) return true; } catch {} await new Promise((r) => setTimeout(r, 500)); }
  return false;
};

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

  // 首次安装：铺 workflow.json/roles.json/extensions（已存在不覆盖——配置是用户的）
  const bootstrap = () => {
    const src = join(RES_DIR, "bootstrap");
    if (!existsSync(src)) return;
    const copy = (from, to) => {
      mkdirSync(to, { recursive: true });
      for (const f of readdirSync(from, { withFileTypes: true })) {
        if (f.isDirectory()) copy(join(from, f.name), join(to, f.name));
        else if (!existsSync(join(to, f.name))) copyFileSync(join(from, f.name), join(to, f.name));
      }
    };
    copy(src, WF_ROOT);
    log("[bootstrap] config dir ready");
  };

  const createWindow = (port) => {
    splash?.close();
    win = new BrowserWindow({ width: 1280, height: 860, title: "Team Pi" });
    win.loadURL(`http://127.0.0.1:${port}/ui/`);
    // kernel 重启窗口期加载失败 → 自动重试（respawn 在跑，等它起来）
    win.webContents.on("did-fail-load", () => { if (!win || loadRetries++ > 10) return; setTimeout(() => { try { win?.loadURL(`http://127.0.0.1:${port}/ui/`); } catch {} }, 3000); });
    win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: "deny" }; });
    win.on("closed", () => { win = null; });
  };

  app.whenReady().then(async () => {
    mkdirSync(join(os.homedir(), ".pi/agent/logs"), { recursive: true });
    log("=== app start ===");
    bootstrap();
    showSplash();

    let port = null;
    for (const p of PORTS) {
      if (await isOurKernel(p)) { port = p; setSplash(`连接内核 :${p}`); log(`[port] attach existing kernel :${p}`); break; }
      if (await portFree(p)) { port = p; setSplash(`启动内核 :${p}…`); kernelChild = spawnKernel(p); break; }
      log(`[port] :${p} 被非本应用进程占用，顺延`);
    }
    if (port === null) { dialog.showErrorBox("Team Pi", `端口 ${PORTS.join("/")} 均被占用且无法识别。日志：${LOG_FILE}`); app.quit(); return; }

    if (await waitUi(port)) { respawnAttempts = 0; createWindow(port); } // 起来过一次 → respawn 计数归零
    else { dialog.showErrorBox("Team Pi", `内核 60s 内未就绪（端口 ${port}）。日志：${LOG_FILE}`); app.quit(); }
  });

  app.on("before-quit", () => { userQuit = true; });
  app.on("window-all-closed", () => {
    userQuit = true;
    if (kernelChild) { try { kernelChild.kill(); } catch {} }
    app.quit();
  });
}
