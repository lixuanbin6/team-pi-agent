// gitlab-exec.ts — GitLab 合并收尾执行器（kind=gitlab.merge_request，批准后内核侧执行）
// 执行序（规格 §5.2 批准侧）：漂移复检 → push → 建 MR → 自动合并 → 回写。
// 失败语义（沿用决策基建纪律）：确定性失败 → failed；结果未知（transport/超时）→ verify，
// 绝不自动重发（重批会重复建 MR）。每步经 finish 持久化 status/note/externalRef + 决策帧 + 审计。
// 防污染：执行前复检 diff 文件清单——出现冻结外文件 → failed「分支已漂移」（push 不发生）。
import { createMergeRequest, mergeMergeRequest, type GitlabCfg } from "./gitlab";
import type { DecisionItem } from "./decision-store";

export interface GitlabExecDeps {
  recordId: string;
  it: DecisionItem; // payload: { projectPath, source, target, files, worktreeCwd }
  operator: string;
  finish: (recordId: string, item: DecisionItem, status: "done" | "failed" | "verify", note: string, operator: string, externalRef?: string) => void;
  runGit(cwd: string, args: string[]): { ok: boolean; stdout: string };
  gitlab: GitlabCfg | null;
  worktreeCwd: string; // 兜底：payload.worktreeCwd 缺失时使用
}

export async function execGitlabMergeItem(d: GitlabExecDeps): Promise<"done" | "failed" | "verify"> {
  const payload = (d.it.payload ?? {}) as { projectPath?: string; source?: string; target?: string; files?: string[]; worktreeCwd?: string; mrTitle?: string; summary?: string };
  const cwd = payload.worktreeCwd || d.worktreeCwd;
  const projectPath = payload.projectPath ?? "";
  const source = payload.source ?? "";
  const target = payload.target ?? "";
  const finish = (status: "done" | "failed" | "verify", note: string, externalRef?: string) =>
    d.finish(d.recordId, d.it, status, note, d.operator, externalRef);

  if (!d.gitlab) { finish("failed", "GITLAB_TOKEN / GITLAB_BASE_URL 未配置，无法执行合并"); return "failed"; }
  if (!projectPath || !source || !target) { finish("failed", "决策记录 payload 不完整（缺 projectPath/source/target）"); return "failed"; }

  // ⓪ 漂移复检：重跑 diff，出现冻结外文件 → 拒绝执行（push 不发生）
  const freshDiff = d.runGit(cwd, ["diff", "--name-only", `origin/${target}...${source}`]);
  if (!freshDiff.ok) {
    // fail-closed（终审 I1）：复检本身失败（引用被删/仓库异常）时绝不 push——带病 push 违反防污染纪律
    finish("failed", `漂移复检失败（diff 不可执行），拒绝 push：${freshDiff.stdout.trim().slice(0, 150)}`);
    return "failed";
  }
  const frozen = new Set((payload.files ?? []).map((f) => f.trim()));
  const drifted = freshDiff.ok ? freshDiff.stdout.split("\n").map((f) => f.trim()).filter((f) => f && !frozen.has(f)) : [];
  if (drifted.length) {
    finish("failed", `分支已漂移，请重新提案：本次变更含未冻结文件 ${drifted.slice(0, 5).join("、")}${drifted.length > 5 ? ` 等 ${drifted.length} 个` : ""}`);
    return "failed";
  }

  // ① push source
  const push = d.runGit(cwd, ["push", "origin", source]);
  if (!push.ok) { finish("failed", `push ${source} 失败：${push.stdout.trim().slice(0, 200)}`); return "failed"; }

  // ② 建 MR
  const mrTitle = payload.mrTitle ?? d.it.title;
  const mrSummary = payload.summary ?? "";
  const mr = await createMergeRequest(d.gitlab, { projectPath, source, target, title: mrTitle, description: `${mrSummary}\n\n合并提案（pi 工单工作流自动创建）`.trim() });
  if (!mr.ok) {
    if (mr.kind === "transport") { finish("verify", `建 MR 结果未知（${mr.text}）——请人工到 GitLab 核对后再重新提案`); return "verify"; }
    finish("failed", `建 MR 失败：${mr.text}`);
    return "failed";
  }

  // ③ 自动合并
  // 405/406 常为 MR 刚建完的瞬时「不可合并」——短重试 ≤3 次 × 2s（规格 §5.2③），仍失败才定性
  let mg: import("./gitlab").GitResult | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    mg = await mergeMergeRequest(d.gitlab, { projectPath, iid: mr.iid });
    if (mg.ok) break;
    if (mg.kind === "transport") break; // 结果未知 → verify，不重试
    const transient = mg.text.includes("405") || mg.text.includes("406");
    if (!transient || attempt === 3) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  const mg2 = mg as NonNullable<typeof mg>;
  if (!mg2.ok) {
    if (mg2.kind === "transport") { finish("verify", `MR 已建（${mr.mrUrl}）但合并结果未知：${mg2.text}——请人工核对`, mr.mrUrl); return "verify"; }
    finish("failed", `合并失败：${mg2.text}（MR：${mr.mrUrl}，可人工合并或重新提案）`, mr.mrUrl);
    return "failed";
  }

  finish("done", "已合并", mr.mrUrl);
  return "done";
}
