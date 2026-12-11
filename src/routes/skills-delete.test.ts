// skills-delete.test.ts — DELETE /skills 后端单测（只测本任务新增面）：
// ① 正常删除：目录移入回收目录（含 SKILL.md）、源目录消失、返回 {ok, trash}
// ② 根外路径拒绝 ③ 根目录本身拒绝 ④ 非技能目录（无 SKILL.md）拒绝 ⑤ 审计落盘（skills.delete，含原路径与回收路径）
// ⑥ 重名回收目录自动加序号（不覆盖既有条目） ⑦ invalidateSkillParseCache 删缓存条目
// 隔离：PI_WORKFLOWS_ROOT / TEAM_PI_AGENT_DIR 由 bunfig preload 指到临时目录；
// PI_SKILLS_TRASH_DIR 在本文件顶部（惰性读取，模块加载后设值也生效）指到临时目录，测完清理。
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, mkdtempSync, symlinkSync, lstatSync, realpathSync } from "node:fs";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { adminRoutes } from "./admin";
import { WF_ROOT, AGENT_DIR } from "../core/paths";
import { loadSkillsList, skillRootEntries, invalidateSkillParseCache, skillsCacheStats, skillsTrashRoot, clearSkillsParseCache } from "../core/skills";

const TRASH = mkdtempSync(join(tmpdir(), "skills-trash-test-"));
process.env.PI_SKILLS_TRASH_DIR = TRASH; // skillsTrashRoot() 每次调用惰性读取 → 运行前设好即可

const WS = "skills-del-ws";
const projectRoot = join(WF_ROOT, "projects", WS, "skills");
const userRoot = join(AGENT_DIR, "skills");
const outside = join(WF_ROOT, "projects", "not-a-skill-root", "some-skill");

const routes = adminRoutes({
  currentWorkspace: () => WS, setCurrentWorkspace: () => {}, workspaceFile: () => join(WF_ROOT, "projects", WS, "workspace.json"),
  reloadSessions: () => 0, testMcp: async () => ({ ok: true, message: "" }),
  refreshProviderModelsAndReload: async () => ({ endpoint: "", models: [] }),
  runTask: async () => ({}), memCfgCurrent: () => null,
  disposeSessionsOfRole: () => 0, disposeSessionsOfRoles: () => 0,
} as any);

const del = (body: unknown) =>
  routes["DELETE /skills"]!(new Request("http://x/skills", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })) as Promise<Response>;

const mkSkill = (root: string, name: string, withMd = true) => {
  mkdirSync(join(root, name), { recursive: true });
  if (withMd) writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\n---\n# ${name}\ndescription: ${name} 的描述\n`);
};

const auditLog = () => readFileSync(join(WF_ROOT, "audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

beforeAll(() => {
  mkSkill(projectRoot, "deploy-check");
  mkSkill(userRoot, "user-skill");
  mkSkill(join(WF_ROOT, "projects", "not-a-skill-root"), "some-skill"); // 存在但不在任何技能根内
  mkSkill(projectRoot, "plain-dir", false); // 在根内但无 SKILL.md
  expect(skillRootEntries(WS).some((r) => r.dir === projectRoot)).toBe(true); // 夹具就位（project 根按存在性收录）
});

afterAll(() => {
  rmSync(TRASH, { recursive: true, force: true });
  clearSkillsParseCache();
});

describe("DELETE /skills：删除 = 移入回收目录（可恢复）", () => {
  test("正常删除：目录出现在回收目录（含 SKILL.md），源目录消失，返回 {ok, trash}", async () => {
    const res = await del({ path: join(projectRoot, "deploy-check") });
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out.ok).toBe(true);
    expect(existsSync(join(projectRoot, "deploy-check"))).toBe(false);
    expect(existsSync(join(out.trash, "SKILL.md"))).toBe(true);
    expect(basename(out.trash)).toContain("-project-deploy-check");
    expect(out.trash.startsWith(TRASH)).toBe(true);
  });

  test("根外路径拒绝（存在但不在任何技能根内）", async () => {
    const res = await del({ path: outside });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("不在任何技能根目录内");
    expect(existsSync(outside)).toBe(true); // 未动
  });

  test("根目录本身拒绝", async () => {
    for (const root of [projectRoot, userRoot]) {
      const res = await del({ path: root });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain("根目录本身");
      expect(existsSync(root)).toBe(true);
    }
  });

  test("非技能目录（根内但无 SKILL.md）拒绝", async () => {
    const res = await del({ path: join(projectRoot, "plain-dir") });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("SKILL.md");
    expect(existsSync(join(projectRoot, "plain-dir"))).toBe(true);
  });

  test("审计落盘：skills.delete，detail 含原路径与回收路径", async () => {
    const hits = auditLog().filter((e: any) => e.action === "skills.delete");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].object).toContain(join(projectRoot, "deploy-check"));
    expect(hits[0].detail).toContain(join(projectRoot, "deploy-check"));
    expect(hits[0].detail).toContain(TRASH);
  });

  test("重名回收目录自动加序号：不覆盖既有条目，换个新路径落盘", async () => {
    const t = new Date(); const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}`;
    const pre = join(TRASH, `${stamp}-project-retry`);
    mkdirSync(pre, { recursive: true }); // 预占路由将计算的目标名（跨秒边界时路由换新时间戳，断言仍成立）
    mkSkill(projectRoot, "retry");
    const res = await del({ path: join(projectRoot, "retry") });
    const out = await res.json();
    expect(out.ok).toBe(true);
    expect(out.trash).not.toBe(pre); // 没有覆盖预占目录
    expect(existsSync(out.trash)).toBe(true);
    expect(existsSync(pre)).toBe(true);
  });

  test("invalidateSkillParseCache：按旧 SKILL.md 路径删缓存条目", () => {
    clearSkillsParseCache();
    mkSkill(userRoot, "cached-one");
    loadSkillsList(WS); // 解析入缓存
    const before = skillsCacheStats().entries;
    expect(before).toBeGreaterThan(0);
    invalidateSkillParseCache(join(userRoot, "cached-one"));
    expect(skillsCacheStats().entries).toBe(before - 1);
  });
});

describe("DELETE /skills：软链接条目与路径形态（线上缺陷修复）", () => {
  test("用户级根下的软链接删除：链接本身进回收目录，共享目标完好且仍能被扫描到", async () => {
    mkSkill(projectRoot, "linked-skill"); // 共享本体（另一根里的真目录）
    symlinkSync(join(projectRoot, "linked-skill"), join(userRoot, "linked-skill"));
    const res = await del({ path: join(userRoot, "linked-skill") });
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out.ok).toBe(true);
    expect(lstatSync(out.trash).isSymbolicLink()).toBe(true); // 回收的是链接本身
    expect(existsSync(join(userRoot, "linked-skill"))).toBe(false); // 链接已移走
    expect(existsSync(join(projectRoot, "linked-skill", "SKILL.md"))).toBe(true); // 共享本体未动
    const scanned = loadSkillsList(WS).find((s: any) => s.name === "linked-skill");
    expect(scanned?.source).toBe("project"); // 目标仍能被扫描到（未被误删）
    const hit = auditLog().filter((e: any) => e.action === "skills.delete").at(-1);
    expect(hit.detail).toContain("软链接 →"); // 审计注明软链接与目标真实路径
    expect(hit.detail).toContain(realpathSync(join(projectRoot, "linked-skill")));
  });

  test("软链接指向非技能目录 → 400，链接原地保留", async () => {
    symlinkSync(join(projectRoot, "plain-dir"), join(userRoot, "bad-link")); // plain-dir 无 SKILL.md
    const res = await del({ path: join(userRoot, "bad-link") });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("SKILL.md");
    expect(existsSync(join(userRoot, "bad-link"))).toBe(true);
  });

  test("悬空软链接 → 400", async () => {
    symlinkSync(join(projectRoot, "ghost-target"), join(userRoot, "dangling-link"));
    const res = await del({ path: join(userRoot, "dangling-link") });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("悬空");
    expect(lstatSync(join(userRoot, "dangling-link")).isSymbolicLink()).toBe(true); // existsSync 会跟随链接（悬空即 false），用 lstat 验证链接还在
  });

  test("嵌套路径（root/a/b）→ 400（技能只扫直接子目录）", async () => {
    mkdirSync(join(projectRoot, "plain-dir", "sub"), { recursive: true });
    const res = await del({ path: join(projectRoot, "plain-dir", "sub") });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("直接子项");
    expect(existsSync(join(projectRoot, "plain-dir", "sub"))).toBe(true);
  });

  test("不存在的路径 → 400", async () => {
    const res = await del({ path: join(projectRoot, "nope") });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("不存在");
  });
});
