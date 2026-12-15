// propose-gitlab-merge.test.ts — 合并提案工具：git 自检矩阵 ①-⑥ + 冻结内容 + 卡面
// fixture：临时裸仓库当 origin + 工作副本（真实 git 命令，io.runGit 走真实现）；
// clone 后把 origin URL 指向假 GitLab 地址（后续自检只读本地 tracking ref，不触网）
import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createProposeGitlabMergeTool, type GitlabMergeIo } from "./propose-gitlab-merge";

const TMP = join(require("node:os").tmpdir(), `pgm-test-${Math.random().toString(36).slice(2, 8)}`);
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// 建一个带 origin(main) + feat 分支（领先 n 个实文件提交）的工作副本，origin URL 指向假 GitLab
function makeRepo(opts: { files?: number } = {}): string {
  const id = Math.random().toString(36).slice(2, 8);
  const origin = join(TMP, `o-${id}.git`);
  const work = join(TMP, `w-${id}`);
  dirs.push(origin, work);
  mkdirSync(origin, { recursive: true });
  const g = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: work });
  mkdirSync(work, { recursive: true });
  g(["init", "--bare", "-b", "main", origin]);
  g(["clone", origin, "."]);
  g(["config", "user.email", "t@t"]);
  g(["config", "user.name", "t"]);
  writeFileSync(join(work, "seed.txt"), "seed");
  g(["add", "seed.txt"]);
  g(["commit", "-m", "seed"]);
  g(["push", "-u", "origin", "main"]);
  g(["checkout", "-b", "feat"]);
  const n = opts.files ?? 2;
  for (let i = 1; i <= n; i++) {
    writeFileSync(join(work, `f${i}.txt`), `c${i}`);
    g(["add", `f${i}.txt`]);
    g(["commit", "-m", `commit ${i}`]);
  }
  g(["remote", "set-url", "origin", "https://git.meiguanjia.net/gitlab/smoke/repo.git"]);
  return work;
}

const git = (cwd: string) => (args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd });
  return { ok: r.exitCode === 0, stdout: r.stdout.toString() };
};

const fullEnv = { GITLAB_TOKEN: "t", GITLAB_BASE_URL: "https://git.meiguanjia.net" };

function makeIo(cwd: string, env: any = fullEnv) {
  const records: any[] = [];
  const frames: any[] = [];
  const io: GitlabMergeIo = {
    runGit: (_cwd, args) => git(cwd)(args),
    createDecisionRecord: (rec) => { records.push(rec); return { id: `rec-${records.length}` }; },
    emit: (f) => frames.push(f),
    env,
  };
  return { io, records, frames };
}

const run = async (cwd: string, io: GitlabMergeIo, params: any) => {
  const t = createProposeGitlabMergeTool("c-x:analyst", cwd, io);
  return await t.execute("id1", params);
};

describe("自检矩阵", () => {
  test("⑥ 缺 GITLAB_TOKEN → isError，不建记录不弹卡", async () => {
    const cwd = makeRepo();
    const { io, records, frames } = makeIo(cwd, { GITLAB_BASE_URL: "https://git.meiguanjia.net" });
    const r = await run(cwd, io, { title: "t", source_branch: "feat", target_branch: "main", summary: "s" });
    expect(r.isError).toBe(true);
    expect((r as any).content[0].text).toContain("GITLAB_TOKEN");
    expect(records.length).toBe(0);
    expect(frames.length).toBe(0);
  });

  test("⑤ origin 非 GitLab host（GitHub）→ isError", async () => {
    const cwd = makeRepo();
    Bun.spawnSync(["git", "remote", "set-url", "origin", "https://github.com/x/y.git"], { cwd });
    const { io, records, frames } = makeIo(cwd);
    const r = await run(cwd, io, { title: "t", source_branch: "feat", target_branch: "main", summary: "s" });
    expect(r.isError).toBe(true);
    expect((r as any).content[0].text).toContain("GitLab");
    expect(records.length).toBe(0);
    expect(frames.length).toBe(0);
  });

  test("① 当前分支 ≠ source_branch → isError", async () => {
    const cwd = makeRepo(); // 当前在 feat
    const { io, records } = makeIo(cwd);
    const r = await run(cwd, io, { title: "t", source_branch: "main", target_branch: "main", summary: "s" });
    expect(r.isError).toBe(true);
    expect((r as any).content[0].text).toContain("当前分支");
    expect(records.length).toBe(0);
  });

  test("② source == target → isError", async () => {
    const cwd = makeRepo();
    const { io, records } = makeIo(cwd);
    const r = await run(cwd, io, { title: "t", source_branch: "feat", target_branch: "feat", summary: "s" });
    expect(r.isError).toBe(true);
    expect((r as any).content[0].text).toContain("target");
    expect(records.length).toBe(0);
  });

  test("③ 零未推提交（feat 领先 0 个提交）→ isError", async () => {
    const cwd = makeRepo({ files: 0 }); // feat 建在 main 上、无任何提交
    const { io, records } = makeIo(cwd);
    const r = await run(cwd, io, { title: "t", source_branch: "feat", target_branch: "main", summary: "s" });
    expect(r.isError).toBe(true);
    expect((r as any).content[0].text).toContain("未推提交");
    expect(records.length).toBe(0);
  });

  test("④ 空文件 diff（只有空提交）→ isError", async () => {
    const cwd = makeRepo();
    Bun.spawnSync(["git", "reset", "--hard", "origin/main"], { cwd }); // 丢掉实文件提交
    Bun.spawnSync(["git", "commit", "--allow-empty", "-m", "empty"], { cwd }); // 只剩空提交：③ 过、④ 拦
    const { io, records } = makeIo(cwd);
    const r = await run(cwd, io, { title: "t", source_branch: "feat", target_branch: "main", summary: "s" });
    expect(r.isError).toBe(true);
    expect((r as any).content[0].text).toContain("文件");
    expect(records.length).toBe(0);
  });

  test("全过 → 决策记录冻结 + ask 卡含 source→target；files/commits 截断", async () => {
    const cwd = makeRepo({ files: 101 }); // 101 个文件提交 → files 截 100、commits 截 20
    const { io, records, frames } = makeIo(cwd);
    const r = await run(cwd, io, { title: "合并提案", source_branch: "feat", target_branch: "main", summary: "功能完成" });
    expect(r.isError).toBe(false);
    expect(records.length).toBe(1);
    const rec = records[0];
    const item = rec.items[0];
    expect(item.kind).toBe("gitlab.merge_request");
    expect(item.title).toBe("feat → main");
    expect(item.payload.projectPath).toBe("gitlab/smoke/repo");
    expect(item.payload.files.length).toBe(101); // 终审 I2：冻结完整清单（不截断，防漂移误报）
    expect(item.payload.filesTotal).toBe(101);
    expect(item.payload.commits.length).toBe(20);
    expect(item.payload.worktreeCwd).toBe(cwd);
    expect(item.payload.purity).toBe("pass");
    expect(rec.summary).toBe("功能完成");
    expect(frames.length).toBe(1);
    expect(frames[0].type).toBe("ask");
    expect(frames[0].question).toContain("[source] feat → [target] main");
    expect(frames[0].question).toContain("变更文件 101");
  });
});
