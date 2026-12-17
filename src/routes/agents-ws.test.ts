// agents-ws.test.ts — PLAN-AGENTS-WS 阶段 1：agent 工作区 CRUD 路由单测（对齐 skills-delete.test.ts 模式）
// 覆盖：create 正则/同名 409/成功结构/skills symlink all-or-nothing；delete 缺 confirm/流式 409/
// force 后回收目录含 workspace.json/切走 + WS_CURRENT_FILE 落盘/快照强制落盘；audit 断言。
// 隔离：PI_WORKFLOWS_ROOT / TEAM_PI_AGENT_DIR 由 bunfig preload 指到临时目录；
// 回收/快照根经 PI_AGENTS_TRASH_DIR / PI_AGENTS_BACKUP_DIR 惰性 env 覆盖（风险表 #6，测完清理）。
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, mkdtempSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agentsWsRoutes, type AgentsWsDeps } from "./agents-ws";
import { WF_ROOT, WS_CURRENT_FILE } from "../core/paths";

const TRASH = mkdtempSync(join(tmpdir(), "agentsws-trash-test-"));
const BACKUPS = mkdtempSync(join(tmpdir(), "agentsws-backup-test-"));
process.env.PI_AGENTS_TRASH_DIR = TRASH; // agentTrashRoot() 每次调用惰性读取 → 运行前设好即可
process.env.PI_AGENTS_BACKUP_DIR = BACKUPS;

let current = "proj-base";
let streaming: string[] = [];
const deps: AgentsWsDeps = {
  currentWorkspace: () => current,
  setCurrentWorkspace: (n) => { current = n; },
  reloadSessions: () => 0,
  streamingSessions: () => streaming,
};
const routes = agentsWsRoutes(deps);

const post = (body: unknown) =>
  routes["POST /agents/workspaces/create"]!(new Request("http://x/create", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })) as Promise<Response>;
const del = (body: unknown) =>
  routes["DELETE /agents/workspaces"]!(new Request("http://x/delete", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })) as Promise<Response>;
const list = () => routes["GET /agents/workspaces"]!(new Request("http://x/list")) as Response;

const wsDir = (n: string) => join(WF_ROOT, "agents", n);
const auditLog = () => readFileSync(join(WF_ROOT, "audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

beforeAll(() => {
  // 剩余工作区：删除当前 agent 工作区后要切到「剩余第一个」——预先放一个项目作接盘
  mkdirSync(join(WF_ROOT, "projects", "proj-base"), { recursive: true });
  writeFileSync(join(WF_ROOT, "projects", "proj-base", "workspace.json"), JSON.stringify({ name: "proj-base", kind: "project" }));
  // all-or-nothing 夹具：_shared 里一个真实技能
  mkdirSync(join(WF_ROOT, "_shared", "skills", "real-skill"), { recursive: true });
  writeFileSync(join(WF_ROOT, "_shared", "skills", "real-skill", "SKILL.md"), "---\nname: real-skill\n---\ndescription: x\n");
  current = "proj-base";
  writeFileSync(WS_CURRENT_FILE, `${current}\n`);
});

afterAll(() => {
  rmSync(TRASH, { recursive: true, force: true });
  rmSync(BACKUPS, { recursive: true, force: true });
});

describe("POST /agents/workspaces/create", () => {
  test("name 正则：非法名 400（空/空格/../点开头）", async () => {
    for (const bad of ["", "has space", "a/b", ".hidden", "../evil"]) {
      const res = await post({ name: bad });
      expect(res.status).toBe(400);
    }
  });

  test("同名 409：agents 已存在；与 projects 同名也 409（workspaceConfigFile 歧义防护）", async () => {
    expect((await post({ name: "dup-ws" })).status).toBe(200);
    const res = await post({ name: "dup-ws" });
    expect(res.status).toBe(409);
    const res2 = await post({ name: "proj-base" }); // projects/ 下已存在
    expect(res2.status).toBe(409);
    expect(existsSync(join(WF_ROOT, "agents", "proj-base"))).toBe(false); // 未误建 agents 侧目录
  });

  test("成功结构：目录三件套 + workspace.json 原子落盘（kind/memory/skills 骨架）+ 不自动切换当前工作区", async () => {
    const res = await post({ name: "good-ws", description: "测试工作区" });
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out).toEqual({ ok: true, name: "good-ws", dir: wsDir("good-ws"), created: true });
    for (const sub of ["scripts", "prompts", "skills"]) expect(existsSync(join(wsDir("good-ws"), sub))).toBe(true);
    const cfg = JSON.parse(readFileSync(join(wsDir("good-ws"), "workspace.json"), "utf8"));
    expect(cfg).toMatchObject({ name: "good-ws", kind: "agent", mcp: [], skills: { disabled: [] }, memory: { enabled: false, scope: "" }, description: "测试工作区" });
    expect(existsSync(join(wsDir("good-ws"), "workspace.json.tmp"))).toBe(false); // tmp+rename 无残留
    expect(current).toBe("proj-base"); // 创建不自动切换
    // 列表收录 + 概览字段自标
    const l = await list().json();
    const hit = l.list.find((x: any) => x.name === "good-ws");
    expect(hit).toMatchObject({ name: "good-ws", hasConfig: true, description: "测试工作区", mcpCount: 0, skillsCount: 0, scriptsCount: 0, promptsCount: 0 });
    expect(typeof hit.totalBytes).toBe("number");
    expect(l.current).toBe("proj-base");
  });

  test("裸目录自标 hasConfig:false（listWorkspaces 对 agents 无条件收录，列表 API 需自标）", async () => {
    mkdirSync(wsDir("bare-ws"), { recursive: true });
    const l = await list().json();
    expect(l.list.find((x: any) => x.name === "bare-ws").hasConfig).toBe(false);
  });

  test("skills all-or-nothing：任一不存在 → 400 且整单未建；全部存在 → symlink 逐个就位", async () => {
    const res = await post({ name: "skill-ws", skills: ["real-skill", "ghost-skill"] });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("ghost-skill");
    expect(existsSync(wsDir("skill-ws"))).toBe(false); // 一个字节都没落

    const res2 = await post({ name: "skill-ws", skills: ["real-skill"] });
    expect(res2.status).toBe(200);
    const link = join(wsDir("skill-ws"), "skills", "real-skill");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(join(link, "SKILL.md"))).toBe(true); // 链接可达目标
  });

  test("audit 落盘：agents-ws.create，object=名字", () => {
    const hit = auditLog().filter((e: any) => e.action === "agents-ws.create" && e.object === "good-ws").at(-1);
    expect(hit.object).toBe("good-ws");
    expect(hit.detail).toContain(wsDir("good-ws"));
  });
});

describe("DELETE /agents/workspaces", () => {
  beforeAll(() => {
    // 铺一个待删工作区：workspace.json + 一层脚本 + 一个 .log（快照排除项断言用）
    mkdirSync(join(wsDir("doomed-ws"), "scripts"), { recursive: true });
    writeFileSync(join(wsDir("doomed-ws"), "workspace.json"), JSON.stringify({ name: "doomed-ws", kind: "agent" }));
    writeFileSync(join(wsDir("doomed-ws"), "scripts", "run.sh"), "echo hi\n");
    writeFileSync(join(wsDir("doomed-ws"), "ticket_watch.log"), "noise\n");
    writeFileSync(join(wsDir("doomed-ws"), ".DS_Store"), "junk");
    current = "doomed-ws";
    writeFileSync(WS_CURRENT_FILE, `${current}\n`);
  });

  test("缺 confirm → 400；不存在 → 400；. 开头名 → 400", async () => {
    expect((await del({ name: "doomed-ws" })).status).toBe(400);
    expect((await del({ name: "doomed-ws", confirm: false })).status).toBe(400);
    expect((await del({ name: "no-such-ws", confirm: true })).status).toBe(400);
    expect((await del({ name: ".DS_Store", confirm: true })).status).toBe(400);
    expect(existsSync(wsDir("doomed-ws"))).toBe(true); // 以上全都没动
  });

  test("当前工作区有流式会话且未 force → 409（带 busy 清单），工作区原地保留", async () => {
    streaming = ["T-1:developer", "T-2:explorer"];
    const res = await del({ name: "doomed-ws", confirm: true });
    expect(res.status).toBe(409);
    const out = await res.json();
    expect(out.busy).toEqual(["T-1:developer", "T-2:explorer"]);
    expect(existsSync(wsDir("doomed-ws"))).toBe(true);
  });

  test("force 删除：回收目录含 workspace.json、快照强制落盘（.DS_Store/.log 被排除）、切换 + WS_CURRENT_FILE 落盘", async () => {
    streaming = ["T-1:developer"];
    const res = await del({ name: "doomed-ws", confirm: true, force: true });
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out.ok).toBe(true);
    expect(out.trash.startsWith(TRASH)).toBe(true);
    expect(existsSync(join(out.trash, "workspace.json"))).toBe(true); // rename 整目录进回收（可恢复）
    expect(existsSync(wsDir("doomed-ws"))).toBe(false);
    // 强制快照独立于回收目录存在
    const snaps = readdirSync(BACKUPS).filter((d) => d.endsWith("-doomed-ws"));
    expect(snaps.length).toBe(1);
    expect(existsSync(join(BACKUPS, snaps[0], "workspace.json"))).toBe(true);
    expect(existsSync(join(BACKUPS, snaps[0], "ticket_watch.log"))).toBe(false); // 快照排除运行时本地产物
    expect(existsSync(join(BACKUPS, snaps[0], ".DS_Store"))).toBe(false);
    // 是当前工作区：切到剩余第一个 + WS_CURRENT_FILE 落盘（逐行对齐 /projects/delete）
    expect(current).toBe("proj-base");
    expect(readFileSync(WS_CURRENT_FILE, "utf8").trim()).toBe("proj-base");
    streaming = [];
  });

  test("非当前工作区删除：不触碰 current 与 WS_CURRENT_FILE", async () => {
    mkdirSync(wsDir("other-ws"), { recursive: true });
    writeFileSync(join(wsDir("other-ws"), "workspace.json"), "{}");
    current = "proj-base";
    const res = await del({ name: "other-ws", confirm: true });
    expect(res.status).toBe(200);
    expect(current).toBe("proj-base");
    expect(readFileSync(WS_CURRENT_FILE, "utf8").trim()).toBe("proj-base");
  });

  test("audit 落盘：agents-ws.delete，detail 含快照与回收路径", () => {
    const hit = auditLog().filter((e: any) => e.action === "agents-ws.delete" && e.object === "doomed-ws").at(-1);
    expect(hit.object).toBe("doomed-ws");
    expect(hit.detail).toContain(BACKUPS);
    expect(hit.detail).toContain(TRASH);
    expect(hit.detail).toContain("force");
  });
});
