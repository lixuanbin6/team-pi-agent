// projects-registry.test.ts — 模式 C：中心项目注册表（登记/同名 409/注销活跃工单闸/看板 join/原子写/600）
// 全部走 opts.file / opts.projectsRoot / opts.runnersFile / opts.stateFile 注入临时文件，不碰真实 WF_ROOT。
import { describe, expect, test, afterEach } from "bun:test";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  registerProject, getProjectRunner, listRegistered, unregisterProject, activeTicketsFor,
  localWorkspaceCreateCommand, PROJECT_NAME_RE,
} from "./projects-registry";
import { registerRunner } from "./runner-hub";

const DIR = join(import.meta.dir, ".ekko-tmp", "projects-registry-test");
const FILE = join(DIR, "projects-registry.json");
const PROJECTS_ROOT = join(DIR, "projects");
const RUNNERS_FILE = join(DIR, "runners.json");
const STATE_FILE = join(DIR, "state.json");
const T0 = 1_767_225_600_000; // 固定基准时刻（2026-01-01 附近，任意确定值）
const opts = (extra: Record<string, unknown> = {}) => ({ file: FILE, projectsRoot: PROJECTS_ROOT, ...extra });

afterEach(() => { rmSync(DIR, { recursive: true, force: true }); });

describe("registerProject（登记）", () => {
  test("登记成功：条目读回一致；重复登记 → 409", () => {
    const r = registerProject("hybrid-demo", "r-abc12345", { ...opts({ now: T0 }), localPath: "/Users/lixb/code/demo", description: "本机模式示例" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.project.name).toBe("hybrid-demo");
      expect(r.project.runnerId).toBe("r-abc12345");
      expect(r.project.registeredAt).toBe(new Date(T0).toISOString());
      expect(r.project.localPath).toBe("/Users/lixb/code/demo");
    }
    const got = getProjectRunner("hybrid-demo", opts());
    expect(got?.runnerId).toBe("r-abc12345");
    // 重复登记 → 409（错误里带回原归属）
    const dup = registerProject("hybrid-demo", "r-other", opts());
    expect(dup).toMatchObject({ ok: false, status: 409 });
    expect((dup as any).error).toContain("r-abc12345");
  });

  test("D-2 边界修复：云端 projects/ 有同名目录不再阻止本机模式登记（两形态并存合法）", () => {
    mkdirSync(join(PROJECTS_ROOT, "cloud-proj", "repo"), { recursive: true });
    const r = registerProject("cloud-proj", "r-abc12345", opts());
    expect(r).toMatchObject({ ok: true }); // 本机模式数据在成员本机，云端目录属于云端模式——互不相干
    // 但 registry 内同名仍互斥（同一登记表唯一）
    const dup = registerProject("cloud-proj", "r-abc12345", opts());
    expect(dup).toMatchObject({ ok: false, status: 409 });
  });

  test("名称校验：空名/非法字符 → 400；W v2：runnerId 可选（团队项目无机器绑定）", () => {
    expect(registerProject("", "r-1", opts())).toMatchObject({ ok: false, status: 400 });
    expect(registerProject("bad name!", "r-1", opts())).toMatchObject({ ok: false, status: 400 });
    expect(registerProject("ok-name", " ", opts())).toMatchObject({ ok: true }); // W v2：空 runnerId = 团队项目（合法）
    expect(PROJECT_NAME_RE.test("a.b_c-d1")).toBe(true);
    expect(PROJECT_NAME_RE.test("-lead")).toBe(false);
  });
});

describe("listRegistered（看板 join）", () => {
  test("join runners.json：runnerName/runnerOnline 按在线窗口派生；registeredAt 新→旧排序", () => {
    const { runnerId } = registerRunner("lixb-macmini", ["bash", "read"], { file: RUNNERS_FILE, now: T0 });
    registerProject("proj-old", runnerId, { ...opts({ now: T0 }) });
    registerProject("proj-new", runnerId, { ...opts({ now: T0 + 3 }) });
    // T0+50s：runner 心跳新鲜（窗口 90s 内）→ 在线
    const list = listRegistered({ ...opts({ now: T0 + 50_000 }), runnersFile: RUNNERS_FILE });
    expect(list.map((p) => p.name)).toEqual(["proj-new", "proj-old"]); // 新→旧
    expect(list[0].runnerName).toBe("lixb-macmini");
    expect(list[0].runnerOnline).toBe(true);
    // T0+200s：超 90s 窗口 → 离线派生
    const later = listRegistered({ ...opts({ now: T0 + 200_000 }), runnersFile: RUNNERS_FILE });
    expect(later[0].runnerOnline).toBe(false);
    // 不注入 runnersFile → join 不到，runnerOnline=false（不炸）
    const noJoin = listRegistered(opts());
    expect(noJoin[0].runnerName).toBeUndefined();
    expect(noJoin[0].runnerOnline).toBe(false);
  });
});

describe("unregisterProject（注销）", () => {
  test("未登记 → 404；活跃工单存在 → 409（列工单 id）；无活跃 → ok", () => {
    registerProject("demo", "r-1", { ...opts({ now: T0 }) });
    expect(unregisterProject("never", opts())).toMatchObject({ ok: false, status: 404 });
    // 活跃工单（developing，未归档）→ 409
    mkdirSync(DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify({ tickets: {
      "T-1": { id: "T-1", project: "demo", stage: "developing" },
      "T-2": { id: "T-2", project: "demo", stage: "done" },        // 终态不算活跃
      "T-3": { id: "T-3", project: "demo", stage: "developing", archived: true }, // 已归档不算
      "T-4": { id: "T-4", project: "other", stage: "developing" }, // 别的项目不相关
    } }));
    const blocked = unregisterProject("demo", { ...opts(), stateFile: STATE_FILE });
    expect(blocked).toMatchObject({ ok: false, status: 409 });
    expect((blocked as any).error).toContain("T-1");
    expect((blocked as any).error).not.toContain("T-2");
    // 推进到 done → 可注销
    writeFileSync(STATE_FILE, JSON.stringify({ tickets: { "T-1": { id: "T-1", project: "demo", stage: "done" } } }));
    expect(unregisterProject("demo", { ...opts(), stateFile: STATE_FILE })).toEqual({ ok: true });
    expect(getProjectRunner("demo", opts())).toBeUndefined();
    // activeTicketsFor：state.json 不存在 → 空表不炸
    expect(activeTicketsFor("demo", join(DIR, "no-such-state.json"))).toEqual([]);
  });
});

describe("存储安全：600 权限 + 原子写", () => {
  test("落盘权限 0600；无 .tmp 残留；坏 JSON 回落空表不炸", () => {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(FILE, "{ broken");
    expect(listRegistered(opts())).toEqual([]);
    registerProject("sec-proj", "r-x", { ...opts({ now: T0 }) });
    const mode = statSync(FILE).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(existsSync(`${FILE}.tmp`)).toBe(false);
    expect(listRegistered(opts())[0].name).toBe("sec-proj");
  });
});

describe("localWorkspaceCreateCommand（本机创建命令）", () => {
  test("缺省目录用 $HOME（不引号以展开）+ workspace.json heredoc 原样落盘", () => {
    const cmd = localWorkspaceCreateCommand("hybrid-demo");
    expect(cmd).toContain("mkdir -p $HOME/pi-projects/hybrid-demo");
    expect(cmd).toContain("cat > $HOME/pi-projects/hybrid-demo/workspace.json <<'TEAM_PI_WS_EOF'");
    expect(cmd).toContain('"mode": "runner"');
    expect(cmd.endsWith("TEAM_PI_WS_EOF")).toBe(true);
  });

  test("localPath 单引号转义（字面路径，含单引号/特殊字符不逃逸）", () => {
    const cmd = localWorkspaceCreateCommand("p2", "/Users/lixb/it's a dir");
    expect(cmd).toContain(`mkdir -p '/Users/lixb/it'\\''s a dir'`);
    expect(cmd).toContain(`cat > '/Users/lixb/it'\\''s a dir'/workspace.json`);
    // localPath 进 workspace.json 元数据
    expect(cmd).toContain('"localPath": "/Users/lixb/it');
  });
});
