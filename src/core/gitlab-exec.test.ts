// gitlab-exec.test.ts — 批准后执行器：漂移复检 → push → 建 MR → 自动合并 → 回写
// fixture：临时 git 仓库对（bare origin + 工作副本，同 propose-gitlab-merge 测试模式）+ fetchFn stub 的 GitlabCfg
import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execGitlabMergeItem, type GitlabExecDeps } from "./gitlab-exec";
import type { DecisionItem } from "./decision-store";

const TMP = join(require("node:os").tmpdir(), `gex-test-${Math.random().toString(36).slice(2, 8)}`);
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

interface Fixture { work: string; origin: string; originFeatSha: () => string | null }

function makeRepo(): Fixture {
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
  writeFileSync(join(work, "seed.txt"), "s");
  g(["add", "seed.txt"]); g(["commit", "-m", "seed"]);
  g(["push", "-u", "origin", "main"]);
  g(["checkout", "-b", "feat"]);
  for (const f of ["f1.txt", "f2.txt"]) {
    writeFileSync(join(work, f), "x");
    g(["add", f]); g(["commit", "-m", f]);
  }
  return {
    work, origin,
    originFeatSha: () => { const r = Bun.spawnSync(["git", "rev-parse", "feat"], { cwd: origin }); return r.exitCode === 0 ? r.stdout.toString().trim() : null; },
  };
}

const FILES = ["f1.txt", "f2.txt"];
const okFetch = async () => new Response(JSON.stringify({ iid: 7, web_url: "https://git.meiguanjia.net/gitlab/smoke/repo/-/merge_requests/7" }), { status: 201 });

interface StubOps { search?: { status: number; body: any }; create?: { status: number; body: any }; merge?: { status: number; body: any }; throwOnSearch?: boolean }
function routingFetch(ops: StubOps, calls: string[] = []) {
  return async (url: any, init: any) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    if (u.includes("/projects?search=")) { calls.push("search"); if (ops.throwOnSearch) throw new Error("connection reset"); return new Response(JSON.stringify(ops.search?.body ?? [{ id: 471, path_with_namespace: "gitlab/smoke/repo" }]), { status: ops.search?.status ?? 200 }); }
    if (u.includes("/merge_requests") && method === "PUT") { calls.push("merge"); return new Response(JSON.stringify(ops.merge?.body ?? { state: "merged" }), { status: ops.merge?.status ?? 200 }); }
    calls.push("create");
    return new Response(JSON.stringify(ops.create?.body ?? { iid: 7, web_url: "https://git.meiguanjia.net/gitlab/smoke/repo/-/merge_requests/7" }), { status: ops.create?.status ?? 201 });
  };
}

function buildDeps(fx: Fixture, opts: { files?: string[]; stub?: StubOps; calls?: string[]; gitlab?: any } = {}): GitlabExecDeps & { finishes: Array<{ status: string; note: string; externalRef?: string }> } {
  const files = opts.files ?? FILES;
  const finishes: Array<{ status: string; note: string; externalRef?: string }> = [];
  const it: DecisionItem = {
    itemId: "it-1", kind: "gitlab.merge_request", title: "feat → main", status: "pending",
    payload: { repoBasename: "repo", source: "feat", target: "main", files, filesTotal: files.length, worktreeCwd: fx.work, purity: "pass" },
  };
  const base: GitlabExecDeps = {
    recordId: "rec-x",
    it,
    operator: "tester",
    finish: (_recordId, _item, status, note, operator, externalRef) => { finishes.push({ status, note, externalRef }); },
    runGit: (cwd, args) => { const r = Bun.spawnSync(["git", ...args], { cwd }); return { ok: r.exitCode === 0, stdout: r.stdout.toString() }; },
    gitlab: opts.gitlab !== undefined ? opts.gitlab : { base: "https://git.meiguanjia.net", token: "t", fetchFn: routingFetch(opts.stub ?? {}, opts.calls) },
    worktreeCwd: fx.work,
  };
  return Object.assign(base, { finishes });
}

describe("gitlab 执行器", () => {
  test("漂移拒绝：批准后混入冻结外文件 → failed 且不 push（origin feat 引用不出现）", async () => {
    const fx = makeRepo();
    writeFileSync(join(fx.work, "rogue.txt"), "rogue");
    Bun.spawnSync(["git", "add", "rogue.txt"], { cwd: fx.work });
    Bun.spawnSync(["git", "commit", "-m", "rogue"], { cwd: fx.work });
    const before = fx.originFeatSha();
    const d = buildDeps(fx);
    const st = await execGitlabMergeItem(d);
    expect(st).toBe("failed");
    expect(d.finishes[0].note).toContain("分支已漂移");
    expect(fx.originFeatSha()).toBe(before); // push 未发生
  });

  test("子集放行：新提交只改已冻结文件 → done + externalRef=mrUrl + push 发生", async () => {
    const fx = makeRepo();
    writeFileSync(join(fx.work, "f1.txt"), "updated");
    Bun.spawnSync(["git", "add", "f1.txt"], { cwd: fx.work });
    Bun.spawnSync(["git", "commit", "-m", "fix f1"], { cwd: fx.work });
    const d = buildDeps(fx);
    const st = await execGitlabMergeItem(d);
    expect(st).toBe("done");
    expect(d.finishes.at(-1)!.status).toBe("done");
    expect(d.finishes.at(-1)!.externalRef).toContain("merge_requests/7");
    expect(fx.originFeatSha()).not.toBeNull(); // push 发生
  });

  test("push 失败 → failed（原因可见）", async () => {
    const fx = makeRepo();
    Bun.spawnSync(["git", "remote", "set-url", "origin", "/nonexistent/origin.git"], { cwd: fx.work });
    const d = buildDeps(fx);
    const st = await execGitlabMergeItem(d);
    expect(st).toBe("failed");
    expect(d.finishes[0].note).toContain("push");
  });

  test("建 MR business（406）→ failed 且 externalRef 为空", async () => {
    const fx = makeRepo();
    const d = buildDeps(fx, { stub: { create: { status: 406, body: { message: "406 Not Acceptable" } } } });
    const st = await execGitlabMergeItem(d);
    expect(st).toBe("failed");
    expect(d.finishes.at(-1)!.externalRef).toBeUndefined();
  });

  test("建 MR transport（fetch 抛异常）→ verify（绝不 failed）", async () => {
    const fx = makeRepo();
    const d = buildDeps(fx, { stub: { create: { status: 201, body: { iid: 7, web_url: "x/7" } }, throwOnSearch: true } });
    const st = await execGitlabMergeItem(d);
    expect(st).toBe("verify");
    expect(d.finishes.at(-1)!.status).toBe("verify");
  });

  test("合并 business（405 不可合并）→ failed 且 mrUrl 保留在 externalRef（MR 已建要可见）", async () => {
    const fx = makeRepo();
    const d = buildDeps(fx, { stub: { create: { status: 201, body: { iid: 7, web_url: "https://git.meiguanjia.net/gitlab/smoke/repo/-/merge_requests/7" } }, merge: { status: 405, body: { message: "405 Method Not Allowed" } } } });
    const st = await execGitlabMergeItem(d);
    expect(st).toBe("failed");
    expect(d.finishes.at(-1)!.externalRef).toContain("merge_requests/7");
    expect(d.finishes.at(-1)!.note).toContain("405");
  });

  test("全过 → done + note 含「已合并」+ 三步调用齐", async () => {
    const fx = makeRepo();
    const calls: string[] = [];
    const d = buildDeps(fx, { calls });
    const st = await execGitlabMergeItem(d);
    expect(st).toBe("done");
    expect(d.finishes.at(-1)!.note).toContain("已合并");
    expect(calls).toEqual(["search", "create", "merge"]);
  });

  test("gitlab 配置缺失 → failed（不抛异常）", async () => {
    const fx = makeRepo();
    const d = buildDeps(fx, { gitlab: null });
    const st = await execGitlabMergeItem(d);
    expect(st).toBe("failed");
  });
});

describe("终审修复轮", () => {
  test("I1 漂移复检失败（diff 不可执行）→ failed 拒绝 push（fail-closed）", async () => {
    const fx = makeRepo();
    Bun.spawnSync(["git", "update-ref", "-d", "refs/remotes/origin/main"], { cwd: fx.work }); // 本地 target 引用被删
    const before = fx.originFeatSha();
    const d = buildDeps(fx);
    const st = await execGitlabMergeItem(d);
    expect(st).toBe("failed");
    expect(d.finishes[0].note).toContain("漂移复检失败");
    expect(fx.originFeatSha()).toBe(before);
  });

  test("I5 merge 405 短重试（≤3 次）后成功 → done", async () => {
    const fx = makeRepo();
    const calls: string[] = [];
    let m = 0;
    const stub = {
      search: { status: 200, body: [{ id: 471, path_with_namespace: "gitlab/smoke/repo" }] },
      create: { status: 201, body: { iid: 7, web_url: "https://git.meiguanjia.net/gitlab/smoke/repo/-/merge_requests/7" } },
    };
    const d = buildDeps(fx, { calls, gitlab: { base: "https://git.meiguanjia.net", token: "t", fetchFn: async (url: any, init: any) => { const u = String(url); const method = init?.method ?? "GET"; if (u.includes("/projects?search=")) { calls.push("search"); return new Response(JSON.stringify(stub.search.body), { status: stub.search.status }); } if (u.includes("/merge_requests") && method === "PUT") { calls.push("merge"); m++; if (m <= 2) return new Response(JSON.stringify({ message: "405" }), { status: 405 }); return new Response(JSON.stringify({ state: "merged" }), { status: 200 }); } calls.push("create"); return new Response(JSON.stringify(stub.create.body), { status: stub.create.status }); } } });
    const st = await execGitlabMergeItem(d);
    expect(st).toBe("done");
    expect(calls.filter((c) => c === "merge").length).toBe(3); // 2 次 405 + 1 次成功
  });

  test("I4 MR title/summary 来自提案参数（payload 冻结）", async () => {
    const fx = makeRepo();
    const bodies: any[] = [];
    const d = buildDeps(fx, { gitlab: { base: "https://git.meiguanjia.net", token: "t", fetchFn: async (url: any, init: any) => { const u = String(url); if (u.includes("/projects?search=")) return new Response(JSON.stringify([{ id: 471, path_with_namespace: "gitlab/smoke/repo" }]), { status: 200 }); if (u.includes("/merge_requests") && (init?.method ?? "GET") === "POST") bodies.push(JSON.parse(init.body as string)); return new Response(JSON.stringify({ iid: 7, web_url: "https://git.meiguanjia.net/gitlab/smoke/repo/-/merge_requests/7" }), { status: 201 }); } } });
    d.it.payload.mrTitle = "我的合并标题";
    d.it.payload.summary = "功能完成的摘要";
    const st = await execGitlabMergeItem(d);
    expect(st).toBe("done");
    expect(bodies[0].title).toBe("我的合并标题");
    expect(bodies[0].description).toContain("功能完成的摘要");
  });
});
