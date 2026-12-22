// propose-gitlab-merge.ts — GitLab 合并收尾提案工具（统一决策阶段三，复刻 propose_yunxiao_batch 决策基建模式）
// 提案侧零写：git 只读自检 ①-⑥ + 冻结清单进决策记录 + ask 帧（批准卡）。
// push / 建 MR / 自动合并只发生在用户批准后的内核执行器（gitlab-exec.ts）——本文件没有任何写通道。
// 降级语义（与 ask_user 不同）：提案失败以 isError 返回给 agent，不静默降级。
import { spawnSync } from "node:child_process";
import { resolveGitlabCfg } from "./secret-resolver";
import { emit } from "./bus";
import { audit } from "./audit";
import { makeAskId } from "./ask-gate";
import { guardedWrite, currentWorkspaceName } from "./decision-gate";
import { createDecisionRecord, serviceNow } from "./decision-store";
import { resolveProjectPath, repoBasenameFromRemote } from "./gitlab";

const err = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });

export interface GitlabMergeIo {
  runGit(cwd: string, args: string[]): { ok: boolean; stdout: string }; // 只读命令：branch/branch list/log/diff/remote
  createDecisionRecord(rec: Parameters<typeof createDecisionRecord>[0]): { id: string };
  emit(frame: object): void;
  env: { GITLAB_TOKEN?: string; GITLAB_BASE_URL?: string };
}

const defaultIo = (sessionKey: string): GitlabMergeIo => ({
  runGit: (cwd, args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30000 });
    const out = (r.stdout ?? "") + (r.status === 0 ? "" : `\n${r.stderr ?? ""}`);
    return { ok: r.status === 0, stdout: out };
  },
  createDecisionRecord: (rec) => guardedWrite(() => createDecisionRecord(rec)),
  emit: (frame) => emit(frame),
  env: process.env,
} as GitlabMergeIo);

const MAX_FILES = 100;
const MAX_COMMITS = 20;
// D-2：host 团队设置化（与 gitlab.ts 同源）
function gitlabHost(): string {
  try { return resolveGitlabCfg()?.host || "git.meiguanjia.net"; } catch { return "git.meiguanjia.net"; }
}

export function createProposeGitlabMergeTool(sessionKey: string, cwd: string, io: GitlabMergeIo = defaultIo(sessionKey)) {
  const g = (args: string[]) => io.runGit(cwd, args);
  const reject = (reason: string) => err(`合并提案被拒绝：${reason}（不弹批准卡）`);
  return {
    name: "propose_gitlab_merge",
    label: "提交合并提案",
    description:
      "工单开发收尾时调用：起草 feature 分支 → 目标分支的合并提案（系统做纯净自检并弹批准卡）。" +
      "source_branch 必须是当前分支且已含全部提交；target_branch 为集成分支（如 prestg/main，从工单上下文判断）。" +
      "用户批准后系统自动推送分支、创建 Merge Request 并合并。严禁用文本征求合并确认——文字不触发任何写入，也不要直接 push。",
    parameters: {
      type: "object" as const,
      properties: {
        title: { type: "string", description: "合并标题（MR title）" },
        source_branch: { type: "string", description: "源分支（必须是当前分支）" },
        target_branch: { type: "string", description: "目标集成分支（如 prestg / main）" },
        summary: { type: "string", description: "一句话摘要（展示在批准卡）" },
      },
      required: ["title", "source_branch", "target_branch", "summary"],
    },
    async execute(_id: string, params: { title?: string; source_branch?: string; target_branch?: string; summary?: string }) {
      const title = typeof params?.title === "string" ? params.title.trim() : "";
      const source = typeof params?.source_branch === "string" ? params.source_branch.trim() : "";
      const target = typeof params?.target_branch === "string" ? params.target_branch.trim() : "";
      const summary = typeof params?.summary === "string" ? params.summary.trim() : "";
      if (!title || !source || !target || !summary) return err("title / source_branch / target_branch / summary 全部必填。");

      // ⑥ 凭据存在（缺失 → 无法建 MR，提前拒绝）
      if (!io.env.GITLAB_TOKEN || !io.env.GITLAB_BASE_URL) return err("未配置 GITLAB_TOKEN / GITLAB_BASE_URL（工作区 .env），无法创建 MR。");

      // ⑤ 仓库归属：origin 必须指向公司 GitLab（越界防线：GitHub/共享 repo 会话不得提案）
      const remote = g(["remote", "get-url", "origin"]);
      if (!remote.ok) return reject(`读取 origin remote 失败：${remote.stdout.trim()}`);
      if (!resolveProjectPath(remote.stdout.trim())) return reject(`origin（${remote.stdout.trim()}）不指向公司 GitLab（${gitlabHost()}）——本工具只服务公司 GitLab 业务仓库`);
      // 路径解析不可靠（本实例 remote URL 带 /gitlab/ 前缀而真实项目路径没有）——冻结 basename，执行器按搜索解析数字 id
      const repoBasename = repoBasenameFromRemote(remote.stdout.trim());
      if (!repoBasename) return reject(`从 origin 无法解析仓库名：${remote.stdout.trim()}`);

      // ① 当前分支 == source_branch
      const cur = g(["branch", "--show-current"]);
      const current = cur.stdout.trim();
      if (current !== source) return reject(`当前分支是 ${current || "(空)"}，与 source_branch（${source}）不符——先 checkout 到源分支并完成全部提交`);

      // ② source ≠ target
      if (source === target) return reject(`source_branch 与 target_branch 相同（${source}）`);

      // ③ 未推提交 > 0
      const log = g(["log", `origin/${target}..${source}`, "--oneline"]);
      if (!log.ok) return reject(`读取未推提交失败（origin/${target} 可能不存在）：${log.stdout.trim()}`);
      const commits = log.stdout.trim().split("\n").filter(Boolean);
      if (!commits.length) return reject(`没有未推提交（相对 origin/${target}）——无内容可合并`);

      // ④ diff 文件清单非空
      const diff = g(["diff", "--name-only", `origin/${target}...${source}`]);
      if (!diff.ok) return reject(`读取变更文件清单失败：${diff.stdout.trim()}`);
      const files = diff.stdout.trim().split("\n").filter(Boolean);
      if (!files.length) return reject("变更文件清单为空（只有空提交）——无内容可合并");
      if (files.length > 1000) return reject(`变更文件 ${files.length} 个，超过上限 1000——请拆分提案`);

      // 冻结进决策记录（payload 即批准后执行器的全部输入）
      // 终审 I2：冻结完整文件清单（截断会导致批准后漂移复检必然误报）——展示层自行截断
      const payload = {
        repoBasename,
        source,
        target,
        worktreeCwd: cwd,
        files,
        filesTotal: files.length,
        commits: commits.slice(0, MAX_COMMITS),
        mrTitle: title,
        summary,
        purity: "pass",
      };
      try {
        const record = io.createDecisionRecord({
          planVersion: 1,
          workspace: currentWorkspaceName(),
          accountId: "da-kernel", // 提案以系统身份创建；授权归属在批准时由 approve 路由映射真实账号
          origin: { task: "ask", session: sessionKey, step: "propose_gitlab_merge" },
          source: "web",
          deadlineAt: serviceNow() + 48 * 3600_000,
          items: [{ itemId: "it-1", kind: "gitlab.merge_request", title: `${source} → ${target}`, payload, status: "pending" as const }],
          summary: summary.slice(0, 120),
        });
        audit("da-kernel", "decision.propose.gitlab_merge", record.id, `合并提案：${source}→${target}，${files.length} 文件 / ${commits.length} 提交`);
        const question = `${summary}\n[source] ${source} → [target] ${target}｜提交 ${commits.length}｜变更文件 ${files.length}`;
        io.emit({ key: sessionKey, type: "ask", id: makeAskId("propose-merge"), event: "new", question, options: [], recordId: record.id });
        return {
          content: [{ type: "text" as const, text: `批准卡已生成（记录 ${record.id}）：${source} → ${target}，${commits.length} 提交 / ${files.length} 文件。用户批准后系统将推送分支、创建 MR 并自动合并。你现在停止等待，不要自行 push，也不要再用文本征求确认。` }],
          details: { recordId: record.id },
          isError: false,
        };
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e);
        audit("da-kernel", "decision.propose.gitlab_merge", sessionKey, `提案失败：${msg}`);
        return err(`提案失败：${msg}。请改用文本向用户说明清单，并告知经决策 API（POST /decisions）创建。`);
      }
    },
  };
}
