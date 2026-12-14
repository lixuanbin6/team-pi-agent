// agents-backup.test.ts — PLAN-AGENTS-WS 阶段 3：agent 工作区独立快照备份单测（对齐 routes/agents-ws.test.ts 模式）
// 覆盖：快照结构（排除 .DS_Store/*.log）/listBackups 新→旧/20 份裁剪/preRestore 强制快照/
// restore 当前工作区 409 + confirm/越界/不存在错误码/指纹跳过 + 定时器起停。
// 隔离：PI_WORKFLOWS_ROOT 由 bunfig preload 指到临时目录；备份根经 PI_AGENTS_BACKUP_DIR 惰性 env 覆盖
// （风险表 #6，backupRoot() 每次调用惰性读取 → 运行前设好即可），测完清理。
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, mkdtempSync, readdirSync } from "node:fs";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import {
  backupRoot, createBackup, listBackups, pruneBackups, restoreBackup, resolveBackupEntry,
  autoBackupOnce, startAgentsBackupWatch, stopAgentsBackupWatchForTest, resetAgentsBackupStateForTest,
} from "./core/agents-backup";
import { agentWsRoot } from "./core/agents-ws";
import { agentsWsRoutes, type AgentsWsDeps } from "./routes/agents-ws";

const BACKUPS = mkdtempSync(join(tmpdir(), "agents-backup-test-"));
process.env.PI_AGENTS_BACKUP_DIR = BACKUPS;

const wsDir = (n: string) => agentWsRoot(n);
const backupNames = () => readdirSync(BACKUPS);
const entryStem = (n: string) => new RegExp(`^\\d{8}-\\d{6}-${n}`);

beforeAll(() => {
  // 快照结构夹具：正常三件套 + 运行时本地产物（.DS_Store / *.log 必须被排除）
  mkdirSync(join(wsDir("bk-ws"), "scripts"), { recursive: true });
  mkdirSync(join(wsDir("bk-ws"), "prompts"), { recursive: true });
  writeFileSync(join(wsDir("bk-ws"), "workspace.json"), JSON.stringify({ name: "bk-ws", kind: "agent" }));
  writeFileSync(join(wsDir("bk-ws"), "scripts", "a.sh"), "echo hi\n");
  writeFileSync(join(wsDir("bk-ws"), "prompts", "b.md"), "# prompt\n");
  writeFileSync(join(wsDir("bk-ws"), ".DS_Store"), "junk");
  writeFileSync(join(wsDir("bk-ws"), "ticket_watch.log"), "noise\n");
  // restore 夹具：v1 状态先备份，再把运行时改成 v2
  mkdirSync(join(wsDir("rs-ws"), "scripts"), { recursive: true });
  writeFileSync(join(wsDir("rs-ws"), "workspace.json"), JSON.stringify({ name: "rs-ws", kind: "agent", rev: 1 }));
  writeFileSync(join(wsDir("rs-ws"), "scripts", "a.sh"), "v1\n");
  // restore 409 夹具：当前工作区
  mkdirSync(wsDir("cur-ws"), { recursive: true });
  writeFileSync(join(wsDir("cur-ws"), "workspace.json"), "{}");
  // 裁剪夹具（独立工作区，免跨 describe 串扰）
  mkdirSync(wsDir("prune-ws"), { recursive: true });
  writeFileSync(join(wsDir("prune-ws"), "workspace.json"), "{}");
});

afterAll(() => {
  stopAgentsBackupWatchForTest();
  rmSync(BACKUPS, { recursive: true, force: true });
});

// ---------- 快照结构（createBackup/snapshotAgentWs 排除项） ----------
describe("createBackup 快照结构", () => {
  test("stamp 目录 + 排除 .DS_Store/*.log + files/bytes 统计；源目录原样不动", () => {
    const b = createBackup("bk-ws");
    expect(b.dir.startsWith(backupRoot())).toBe(true);
    expect(entryStem("bk-ws").test(basename(b.dir))).toBe(true);
    expect(b.files).toBe(3); // workspace.json + scripts/a.sh + prompts/b.md（排除项不计）
    expect(b.bytes).toBeGreaterThan(0);
    expect(existsSync(join(b.dir, "workspace.json"))).toBe(true);
    expect(existsSync(join(b.dir, "scripts", "a.sh"))).toBe(true);
    expect(existsSync(join(b.dir, "prompts", "b.md"))).toBe(true);
    expect(existsSync(join(b.dir, ".DS_Store"))).toBe(false); // 快照排除运行时本地产物
    expect(existsSync(join(b.dir, "ticket_watch.log"))).toBe(false);
    // 源目录不受影响：排除项仍在运行时原地
    expect(existsSync(join(wsDir("bk-ws"), ".DS_Store"))).toBe(true);
    expect(existsSync(join(wsDir("bk-ws"), "ticket_watch.log"))).toBe(true);
  });

  test("工作区不存在 → 向上抛（路由层转 404）", () => {
    expect(() => createBackup("ghost-ws")).toThrow();
  });
});

// ---------- listBackups / pruneBackups ----------
describe("listBackups 新→旧 + pruneBackups 20 份裁剪", () => {
  test("清单按时间新→旧；ts 从 stamp 反解；序号条目按数值排序（同秒 -10 不会排到 -2 前）", () => {
    const dirs: string[] = [];
    for (let i = 0; i < 5; i++) dirs.push(createBackup("bk-ws").dir); // 同秒连发 → nextStampedDir 序号 -2..-5
    const list = listBackups("bk-ws");
    expect(list.length).toBe(6); // 上一 describe 的首份 + 5 份序号份
    const names = list.map((e) => basename(e.dir));
    expect(new Set(names).size).toBe(6); // 互不覆盖
    // 新→旧：创建顺序在清单里严格逆序（不依赖秒边界；同秒内序号按数值而非字典序）
    const idx = (d: string) => names.indexOf(basename(d));
    expect(idx(dirs[4])).toBeLessThan(idx(dirs[3]));
    expect(idx(dirs[3])).toBeLessThan(idx(dirs[2]));
    expect(idx(dirs[2])).toBeLessThan(idx(dirs[1]));
    expect(idx(dirs[1])).toBeLessThan(idx(dirs[0]));
    for (const e of list) {
      expect(e.dir.startsWith(BACKUPS)).toBe(true);
      expect(e.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
      expect(e.files).toBe(3);
    }
    expect(listBackups("no-such-ws")).toEqual([]); // 无备份不算错
  });

  test("缺省 keep=20：23 份裁掉最旧 3 份；keep 参数生效", () => {
    for (let i = 0; i < 23; i++) createBackup("prune-ws");
    expect(listBackups("prune-ws").length).toBe(23);
    const removed = pruneBackups("prune-ws");
    expect(removed.length).toBe(3);
    const rest = listBackups("prune-ws");
    expect(rest.length).toBe(20);
    // 裁的是最旧（清单尾部），最新保留；被裁目录已不存在且不在剩余清单
    const restNames = rest.map((e) => basename(e.dir));
    for (const d of removed) {
      expect(existsSync(d)).toBe(false);
      expect(restNames.includes(basename(d))).toBe(false);
    }
    expect(pruneBackups("prune-ws", 2).length).toBe(18);
    expect(listBackups("prune-ws").length).toBe(2);
  });
});

// ---------- restore：preRestore 强制快照 + 内容回滚 ----------
describe("restoreBackup preRestore 快照", () => {
  test("覆盖前强制 preRestore（无旁路）：运行时改坏后回滚，旧状态留在 preRestore 快照", () => {
    const v1 = createBackup("rs-ws");
    // 运行时改成 v2：改写 workspace.json、删 a.sh、加 c.sh（同字节数改写场景由指纹测试覆盖，这里改结构）
    writeFileSync(join(wsDir("rs-ws"), "workspace.json"), JSON.stringify({ name: "rs-ws", kind: "agent", rev: 2 }));
    rmSync(join(wsDir("rs-ws"), "scripts", "a.sh"));
    writeFileSync(join(wsDir("rs-ws"), "scripts", "c.sh"), "v2\n");

    const r = restoreBackup("rs-ws", basename(v1.dir));
    // preRestore 快照 = 覆盖前的 v2 现状（不可跳过、不可旁路）
    expect(existsSync(r.preRestoreSnapshot)).toBe(true);
    expect(JSON.parse(readFileSync(join(r.preRestoreSnapshot, "workspace.json"), "utf8")).rev).toBe(2);
    expect(existsSync(join(r.preRestoreSnapshot, "scripts", "c.sh"))).toBe(true);
    expect(existsSync(join(r.preRestoreSnapshot, "scripts", "a.sh"))).toBe(false);
    // 运行时已回到 v1
    expect(JSON.parse(readFileSync(join(wsDir("rs-ws"), "workspace.json"), "utf8")).rev).toBe(1);
    expect(existsSync(join(wsDir("rs-ws"), "scripts", "a.sh"))).toBe(true);
    expect(existsSync(join(wsDir("rs-ws"), "scripts", "c.sh"))).toBe(false);
    expect(r.files).toBe(2);
    // 支持 basename 或绝对路径两种形态（都过双防线）
    const r2 = restoreBackup("rs-ws", v1.dir);
    expect(r2.preRestoreSnapshot).not.toBe(r.preRestoreSnapshot);
  });

  test("备份不存在 / 越界：resolveBackupEntry 双防线", () => {
    expect(resolveBackupEntry("no-such-backup")).not.toBeNull(); // 词法放行，404 交给 existsSync
    expect(resolveBackupEntry("../escape")).toBeNull();
    expect(() => restoreBackup("rs-ws", "../escape")).toThrow(); // core 层双保险（路由层 409 前置）
  });
});

// ---------- 路由层：backup / backups / restore ----------
describe("备份三路由", () => {
  let current = "cur-ws";
  const deps: AgentsWsDeps = {
    currentWorkspace: () => current,
    setCurrentWorkspace: (n) => { current = n; },
    reloadSessions: () => 0,
    streamingSessions: () => [],
  };
  const routes = agentsWsRoutes(deps);
  const post = (key: string, body: unknown) =>
    routes[key]!(new Request("http://x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })) as Promise<Response>;
  const getBackups = (name: string) =>
    routes["GET /agents/workspaces/backups"]!(new Request(`http://x?name=${encodeURIComponent(name)}`)) as Response;

  test("POST /backup：ok 结构 + 名非法 400 + 工作区不存在 404", async () => {
    const res = await post("POST /agents/workspaces/backup", { name: "bk-ws" });
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out).toMatchObject({ ok: true, files: 3 });
    expect(out.backup.startsWith(BACKUPS)).toBe(true);
    expect((await post("POST /agents/workspaces/backup", { name: "../evil" })).status).toBe(400);
    expect((await post("POST /agents/workspaces/backup", { name: "ghost-ws" })).status).toBe(404);
  });

  test("GET /backups：新→旧清单 + name 必填 400", async () => {
    const list = (await getBackups("bk-ws").json()).list;
    expect(list.length).toBeGreaterThanOrEqual(2);
    expect(list[0].dir >= list[1].dir).toBe(true); // 新→旧（同前缀下 stamp 字典序=时间序）
    expect((getBackups("../evil") as Response).status).toBe(400);
    expect((getBackups("") as Response).status).toBe(400);
  });

  test("POST /restore：缺 confirm 400 / 当前工作区 409 先切走 / 越界 409 / 备份不存在 404 / 工作区不存在 404 / 成功结构", async () => {
    const backup = basename(listBackups("rs-ws")[0].dir);
    expect((await post("POST /agents/workspaces/restore", { name: "rs-ws", backup, confirm: false })).status).toBe(400);
    // 当前工作区 409：先切走才放行
    current = "rs-ws";
    const busy = await post("POST /agents/workspaces/restore", { name: "rs-ws", backup, confirm: true });
    expect(busy.status).toBe(409);
    expect((await busy.json()).error).toContain("先切换");
    expect(existsSync(join(wsDir("rs-ws"), "workspace.json"))).toBe(true); // 409 时原地不动
    current = "cur-ws";
    expect((await post("POST /agents/workspaces/restore", { name: "rs-ws", backup: "../evil", confirm: true })).status).toBe(409);
    expect((await post("POST /agents/workspaces/restore", { name: "rs-ws", backup: "no-such-backup", confirm: true })).status).toBe(404);
    expect((await post("POST /agents/workspaces/restore", { name: "ghost-ws", backup, confirm: true })).status).toBe(404);
    const ok = await post("POST /agents/workspaces/restore", { name: "rs-ws", backup, confirm: true });
    expect(ok.status).toBe(200);
    const out = await ok.json();
    expect(out).toMatchObject({ ok: true, restored: "rs-ws" });
    expect(out.preRestoreSnapshot.startsWith(BACKUPS)).toBe(true); // 强制 preRestore 快照落盘
    expect(existsSync(join(out.preRestoreSnapshot, "workspace.json"))).toBe(true);
    expect(current).toBe("cur-ws"); // 不自动切回
  });
});

// ---------- 每日定时自动快照：指纹跳过 + 定时器起停 ----------
describe("autoBackupOnce 指纹跳过 + startAgentsBackupWatch", () => {
  beforeAll(() => resetAgentsBackupStateForTest());

  test("首轮全量快照；指纹未变整轮跳过；单工作区变化只翻牌该工作区", () => {
    const first = autoBackupOnce();
    expect(first.length).toBe(4); // bk-ws / rs-ws / cur-ws / prune-ws 各一份
    for (const n of ["bk-ws", "rs-ws", "cur-ws", "prune-ws"]) {
      const hit = first.find((d) => basename(d).endsWith(n) || new RegExp(`-${n}-\\d+$`).test(basename(d)));
      expect(hit).toBeTruthy();
    }
    expect(autoBackupOnce()).toEqual([]); // 指纹未变：0 次拷贝
    // 只动 bk-ws：只有它翻牌，安静工作区不陪跑
    writeFileSync(join(wsDir("bk-ws"), "scripts", "a.sh"), "echo changed\n"); // 同字节数改写也会翻牌（mtime）
    const third = autoBackupOnce();
    expect(third.length).toBe(1);
    expect(basename(third[0])).toContain("bk-ws");
    // 自动快照同样执行 20 份保留策略：造 20+ 份后自动一轮，计数不涨破 20
    for (let i = 0; i < 25; i++) createBackup("prune-ws");
    autoBackupOnce();
    expect(listBackups("prune-ws").length).toBeLessThanOrEqual(20);
  });

  test("定时器起停：start 后首轮按 initialDelay 触发，stop 后不再增长", async () => {
    resetAgentsBackupStateForTest();
    const curCount = () => backupNames().filter((s) => entryStem("cur-ws").test(s)).length;
    const before = curCount();
    startAgentsBackupWatch(60_000, 30); // 60s 周期 + 30ms 首轮（只验证装配与起停，不等真实周期）
    await new Promise((r) => setTimeout(r, 200));
    expect(curCount()).toBeGreaterThan(before); // reset 后首轮全量：cur-ws 新增快照
    stopAgentsBackupWatchForTest();
    const stable = curCount();
    writeFileSync(join(wsDir("cur-ws"), "workspace.json"), "{}\n\n"); // 再变化：停表后不应再自动快照
    await new Promise((r) => setTimeout(r, 150));
    expect(curCount()).toBe(stable);
    startAgentsBackupWatch(60_000, 30); // 重复 start 幂等（单例定时器）
    stopAgentsBackupWatchForTest();
  });
});
