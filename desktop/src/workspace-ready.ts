// workspace-ready.ts — W-3 终端就绪引擎：项目代码与工单工作树的按需准备（「读不到就自己拉代码」）。
//   职责链：ensureProjectReady（repo 不在 → git clone，带进度事件）→ ensureWorktreeReady
//   （工单 worktree 不在 → git worktree add，基于工单分支或项目基线）→ 都就绪返回本地路径。
//   项目元数据（repo 远端/基线分支）从中心 GET /workspaces 拉取（注册表 v2 的团队资产）。
//   凭据失败（clone 需要认证）→ 结构化引导（v1 自助：ssh key/https keychain——中心不碰成员 git 凭据）。
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ReadyResult { ok: boolean; dir: string; cloned?: boolean; worktreeAdded?: boolean; error?: string; needAuth?: boolean }

export interface ProjectMeta { name: string; repo?: { remote: string; mainBranch?: string; developBranch?: string }; worktreeBaseBranch?: string; localPath?: string }

const run = (cmd: string, args: string[], opts: { cwd?: string; onLine?: (s: string) => void } = {}): Promise<{ code: number; out: string }> =>
  new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, env: process.env });
    let out = "";
    p.stdout.on("data", (d) => { const s = String(d); out += s; opts.onLine?.(s.trim()); });
    p.stderr.on("data", (d) => { const s = String(d); out += s; opts.onLine?.(s.trim()); });
    p.on("close", (code) => resolve({ code: code ?? 1, out }));
  });

/** 团队项目元数据：中心 GET /workspaces（列表含 repo 节——v2 注册表） */
export async function fetchProjectMeta(center: string, token: string, project: string): Promise<ProjectMeta | null> {
  try {
    const res = await fetch(`${center}/workspaces`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) return null;
    const d = (await res.json()) as { list?: (ProjectMeta & { runnerMode?: boolean })[] };
    return d.list?.find((w) => w.name === project) ?? null;
  } catch { return null; }
}

/**
 * 项目就绪：本地 repo 存在即用；不存在 → clone（中心注册的远端）。
 * 路径约定：v2 项目 ~/pi-projects/<name>/repo；v1 兼容 localPath（登记机器路径，本机命中才用）。
 */
export async function ensureProjectReady(
  meta: ProjectMeta,
  say: (m: string) => void,
): Promise<ReadyResult> {
  // 路径解析：localPath（v1 本机命中）优先 → v2 约定 ~/pi-projects/<name>
  const lp = meta.localPath?.replace(/^~(?=\/|$)/, homedir());
  if (lp && existsSync(join(lp, ".git"))) return { ok: true, dir: lp };
  const v2 = join(homedir(), "pi-projects", meta.name, "repo");
  if (existsSync(join(v2, ".git"))) return { ok: true, dir: v2 };
  // v1 旧约定（~/.pi/workspaces/... 本机已有 repo——老部署兼容）
  const legacy = join(homedir(), ".pi", "workspaces", "pi-workflows", "projects", meta.name, "repo");
  if (existsSync(join(legacy, ".git"))) return { ok: true, dir: legacy };

  const remote = meta.repo?.remote;
  if (!remote) {
    return { ok: false, dir: v2, error: `项目 ${meta.name} 无 git 远端登记（中心注册表缺 repo）——且本机无既有副本。请在「新建项目」里录入 git 地址。` };
  }
  // clone（W 核心动作：读不到就自己拉代码）
  say(`📥 项目 ${meta.name} 本地不存在，正在 clone：${remote}`);
  mkdirSync(join(homedir(), "pi-projects", meta.name), { recursive: true });
  const r = await run("git", ["clone", remote, v2], { onLine: (s) => say(`  ${s.slice(0, 120)}`) });
  if (r.code !== 0) {
    const needAuth = /Authentication failed|could not read Username|Permission denied|403| fatal:/.test(r.out);
    return {
      ok: false, dir: v2, needAuth,
      error: needAuth
        ? `clone 需要认证（${remote}）。请先在本机配置 git 凭据：① https → git config --global credential.helper osxkeychain 后任意 git 操作时输入一次账号密码；② 或生成 ssh key 加到 GitLab。配好后重试。`
        : `clone 失败：${r.out.slice(0, 300)}`,
    };
  }
  say(`✅ clone 完成 → ${v2}`);
  return { ok: true, dir: v2, cloned: true };
}

/**
 * 工单工作树就绪：worktree 不在 → git worktree add（工单分支优先，缺省按项目基线建 feature/<id>）。
 * 兼容：工单 pin 的绝对 worktree 路径在本机存在即用（老机器）。
 */
export async function ensureWorktreeReady(
  repoDir: string,
  ticketId: string,
  say: (m: string) => void,
  opts: { worktreeBranch?: string; baseBranch?: string; legacyPath?: string } = {},
): Promise<ReadyResult> {
  // v1 兼容：工单登记的绝对路径在本机命中（登记机器本尊）
  if (opts.legacyPath && existsSync(opts.legacyPath) && existsSync(join(opts.legacyPath, ".git"))) {
    return { ok: true, dir: opts.legacyPath };
  }
  const wt = join(repoDir, "..", "worktrees", ticketId);
  if (existsSync(wt)) return { ok: true, dir: wt };

  // 分支决策：工单分支已存在（远端/本地）→ 直接挂；否则从基线新建 feature/<id>
  const branch = opts.worktreeBranch || `feature/${ticketId}`;
  const base = opts.baseBranch || "main";
  let br = await run("git", ["rev-parse", "--verify", branch], { cwd: repoDir });
  if (br.code !== 0) br = await run("git", ["rev-parse", "--verify", `origin/${branch}`], { cwd: repoDir });
  if (br.code !== 0) {
    say(`🌿 新建工单分支 ${branch}（基于 origin/${base}）`);
    const nb = await run("git", ["worktree", "add", "-b", branch, wt, `origin/${base}`], { cwd: repoDir });
    if (nb.code !== 0) {
      const fb = await run("git", ["worktree", "add", wt, branch], { cwd: repoDir });
      if (fb.code !== 0) return { ok: false, dir: wt, error: `worktree add 失败：${(nb.out || fb.out).slice(0, 300)}` };
    }
  } else {
    say(`🌿 挂载既有分支 ${branch}`);
    const a = await run("git", ["worktree", "add", wt, branch], { cwd: repoDir });
    if (a.code !== 0) {
      const a2 = await run("git", ["worktree", "add", wt, `origin/${branch}`], { cwd: repoDir });
      if (a2.code !== 0) return { ok: false, dir: wt, error: `worktree add 失败：${a2.out.slice(0, 300)}` };
    }
  }
  say(`✅ worktree 就绪 → ${wt}`);
  return { ok: true, dir: wt, worktreeAdded: true };
}

/** 任务包前置：项目+工单双就绪（onTaskPackage 首行调用） */
export async function ensureTicketWorkspace(
  center: string, token: string, ticketId: string, project: string,
  say: (m: string) => void,
  opts: { worktreeBranch?: string; legacyPath?: string } = {},
): Promise<ReadyResult> {
  const meta = await fetchProjectMeta(center, token, project);
  if (!meta) return { ok: false, dir: "", error: `中心无项目 ${project} 登记` };
  const pr = await ensureProjectReady(meta, say);
  if (!pr.ok) return pr;
  return ensureWorktreeReady(pr.dir, ticketId, say, { ...opts, baseBranch: meta.worktreeBaseBranch ?? meta.repo?.mainBranch });
}
