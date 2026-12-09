// worktree.ts — 独立 worktree + feature 分支（幂等）；/worktree 路由与 fanout 共用
// 从 tickets.ts 路由里抽纯逻辑：git 操作不碰 HTTP，fanout 并发拆票也要建隔离工作区
import { existsSync, symlinkSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "./paths";
import { getCurrentWorkspace, workspaceConfigFile } from "./workspace";
import { currentOperator } from "./auth";
import { upsert, pinWorktree, type Ticket } from "./tickets";

// 修复要点英文短名（hotfix 分支名用）：alias 里的 ASCII 片段转 slug（<3 字符的碎片丢弃，避免中英混排只剩 x/id 噪声）、
//   截 40 字；无有效片段（纯中文 alias）回落 fix——中文工单标题照常可用，分支名简短但稳定
export function riskSlug(t: { alias?: string }): string {
  const parts = String(t.alias ?? "").toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  const s = parts.join("-").slice(0, 40).replace(/-+$/g, "");
  return s || "fix";
}

// TEAM-DEPLOY A2：操作者后缀（分支名 _lixb → _{operator}）。operator 缺省=legacy（历史行为原样：feature 骨干
// 带 _lixb、wip 不带后缀——存量分支/远端零迁移）。legacy 名分支名安全（纯 [a-z0-9-_]），其他操作者名进 slug。
export function operatorSlug(operator?: string | null): string {
  return String(operator ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
}

/** 分支名（纯函数，单测覆盖）：A2 身份渗透——_{operator} 后缀；legacy 缺省保持原行为 */
export function branchNameFor(t: { sprint?: string; alias?: string; kind?: string; id?: string }, operator?: string | null, ticketId?: string): string {
  const id = ticketId ?? t.id ?? "UNKNOWN";
  const op = operatorSlug(operator) || "legacy";
  if (t.kind === "risk") {
    return op === "legacy" ? `hotfix/${riskSlug(t)}_lixb` : `hotfix/${riskSlug(t)}_${op}`;
  }
  if (t.sprint) return op === "legacy" ? `feature/${t.sprint}_${id}_lixb` : `feature/${t.sprint}_${id}_${op}`;
  return op === "legacy" ? `feature/wip_${id}` : `feature/wip_${id}_${op}`;
}

export function ensureWorktree(id: string, project?: string): Ticket & { branch: string } {
  const t = upsert(id);
  if (t.stage === "deployed") throw new Error(`已部署工单不再创建工作区`);
  const pname = project ?? t.project ?? getCurrentWorkspace();
  const repoDir = join(WF_ROOT, "projects", pname, "repo");
  if (!existsSync(join(repoDir, ".git"))) throw new Error(`项目 ${pname} 无 repo（${repoDir}）`);
  const wtDir = join(WF_ROOT, "projects", pname, "worktrees", id);
  // 分支名对齐团队规范：sprint 存在时 feature/{sprint}_{工单号}_{操作者}，否则 feature/wip_{工单号}（A2：操作者后缀）
  //   风险项工单（kind=risk）走 hotfix/{修复要点英文}_{操作者}（用户规范 2026-12-07：要点取自工单 alias 的英文片段，不拼工单号）
  const branch = branchNameFor(t, currentOperator(), id);
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  const git = (args: string[], check = true): string => {
    try { return execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }); }
    catch (e: any) { if (check) throw new Error(`git ${args[0]} 失败: ${(e.stderr ?? e.message ?? "").slice(0, 200)}`); return ""; }
  };
  // 幂等：已有该工单的 worktree 直接返回（git 会把路径规范化为 /private/...，用 pathResolve 对齐）
  const list = git(["worktree", "list", "--porcelain"], false);
  let wanted = wtDir; try { wanted = realpathSync(wtDir); } catch {}
  if (list.split("\n").some((l: string) => l.startsWith("worktree ") && (() => { try { return realpathSync(l.slice(9)) === wanted; } catch { return false; } })())) return { ...pinWorktree(id, wtDir, pname), branch };
  // 幂等：分支已存在（上次删了目录没删分支）→ 复用，否则新建
  const hasBranch = git(["branch", "--list", branch], false).trim();
  if (!hasBranch) {
    const wsCfg = (() => { try { return JSON.parse(readFileSync(workspaceConfigFile(pname), "utf8")); } catch { return {}; } })() as { worktreeBaseBranch?: string };
    const base = wsCfg.worktreeBaseBranch ?? "main";
    git(["fetch", "origin", base], false);
    const hasRemote = git(["branch", "--list", "-r", `origin/${base}`], false).trim();
    git(hasRemote ? ["worktree", "add", "-b", branch, wtDir, `origin/${base}`] : ["worktree", "add", "-b", branch, wtDir]);
  } else {
    let r = git(["worktree", "add", wtDir, branch], false);
    if (!existsSync(wtDir)) { git(["worktree", "prune"]); r = git(["worktree", "add", wtDir, branch]); }
  }
  if (!existsSync(wtDir)) throw new Error("worktree 创建失败（见 kernel 日志）");
  // codegraph 共享主索引：symlink 主 repo 的 .codegraph（只读查询够用，agent 不重建索引）
  const mainGraph = join(repoDir, ".codegraph");
  if (existsSync(mainGraph)) { try { symlinkSync(mainGraph, join(wtDir, ".codegraph"), "dir"); } catch {} }
  return { ...pinWorktree(id, wtDir, pname), branch };
}
