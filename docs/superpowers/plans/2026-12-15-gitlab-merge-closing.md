# GitLab 合并收尾 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** pi 工单工作流的合并收尾环节——`propose_gitlab_merge` 提案工具（git 纯净自检 ①-⑥ + 冻结 + 批准卡）→ 用户批准 → 内核执行器 push → 建 MR → 自动合并 → 结果（MR 链接/失败原因）回写决策记录并上卡。

**架构：** 复刻 `propose_yunxiao_batch` 决策基建模式：提案工具（只读+冻结）→ 决策记录（kind=`gitlab.merge_request`）→ ask 帧批准卡 → `executeApprovedBatch` 执行器新增 kind 分支（`core/gitlab-exec.ts`，依赖注入 finishItem）→ GitLab API 轻封装（`core/gitlab.ts`）。item 结构扩展 `note` 字段（失败原因上卡）。提案侧零写。

**技术栈：** Bun kernel（src/）+ React/Vite（web/）；GitLab REST API v4（token header）；测试 bun test + vitest(web .test.tsx)。

**规格：** `product/GITLAB-MERGE-CLOSING-2026-12-15.md`（执行者两份都读）

## 规格修订（本计划对规格的细化，均为 PM 决定）

1. item 冻结纪律扩展：`setItemStatus` 允许变更 `status / externalRef / note` 三字段（note = 失败原因上卡通道；原「仅 status/externalRef」）。
2. 提案自检 ⑥：`GITLAB_TOKEN`/`GITLAB_BASE_URL` 缺失时提案直接 isError（不弹卡）。
3. 执行器落点：`executeApprovedBatch` 循环内 kind 分支前移 gitlab 分支，实现放新文件 `core/gitlab-exec.ts`，`finishItem` 以依赖句柄注入（同 batch client factory 的注入先例）。

## 全局约束

- 复用统一决策基建（决策记录/批准卡/approveItems 四重核验/audit 埋点），不另起审批通道
- 提案侧零写：git 只读命令 + 冻结；push / 建 MR / merge 仅发生在批准后内核执行器
- 失败语义：确定性失败（4xx/权限/冲突/漂移）→ failed；结果未知（超时/transport）→ **verify**，绝不自动重发（防重批重复建 MR）
- done 为吸收态等 plan-store 约束与本功能无关（不触碰会话历史）
- web：AskCard 保持纯受控组件纪律（props 进回调出，不发请求）
- 测试命令：`bun test`、`bun run test:web`、`bun run typecheck`、`bash scripts/verify.sh`
- 行号是 2026-12-15 现状锚点，以符号定位为准

## 审查重点

1. 提案→批准 48h 窗口内分支漂移：执行前复检，新增文件 ⊆ 冻结清单放行、出现冻结外文件 → failed 拒绝 push（任务 3）
2. push / 建 MR / merge 任一步结果未知（超时/transport）→ item=verify 绝不 failed（防重批重复建 MR）（任务 3）
3. origin 非 GitLab 前端 host / GITLAB_TOKEN 缺失 → 提案 isError，绝不弹卡（任务 2）
4. 失败原因持久化到 item.note → 投影 → AskCard 展示，不只进 audit 日志（任务 3/5）
5. 未批准/过期/取消 → 远端零变化、无任何写（任务 3）

---

### 任务 1：GitLab API 封装（core/gitlab.ts）

**文件：**
- 创建：`src/core/gitlab.ts`
- 测试：`src/core/gitlab.test.ts`

**Interfaces：**

```ts
export interface GitlabCfg { base: string; token: string; fetchFn?: typeof fetch } // fetchFn 注入供测试
export function gitlabCfgFromEnv(): GitlabCfg | null           // 读 GITLAB_BASE_URL/GITLAB_TOKEN，缺失 → null
export function resolveProjectPath(remoteUrl: string): string | null
  // https://git.meiguanjia.net/gitlab/hlk/hlk-be-parent.git → "gitlab/hlk/hlk-be-parent"
  // git@git.meiguanjia.net:gitlab/hlk/hlk-be-parent.git   → 同上；非该 host → null
export interface GitResult { ok: true; mrUrl: string; iid: number } | { ok: false; kind: "business" | "transport"; text: string }
export async function createMergeRequest(cfg: GitlabCfg, p: { projectPath: string; source: string; target: string; title: string; description?: string }): Promise<GitResult>
export async function mergeMergeRequest(cfg: GitlabCfg, p: { projectPath: string; iid: number }): Promise<GitResult>
  // POST /projects/:encodeURIComponent(projectPath)/merge_requests；PUT .../:iid/merge
  // HTTP 2xx → ok（mrUrl = `${base}/${projectPath}/-/merge_requests/${iid}`）
  // 4xx（含 406 不可合并/409）→ kind:"business"，text=GitLab message 原文
  // 5xx / 网络异常 / JSON 解析失败 → kind:"transport"（结果未知）
```

- [ ] **步骤 1：编写失败的测试**（fetchFn 用 stub，断言：resolveProjectPath 两形态 + 非 host null；createMR 2xx → ok+mrUrl 拼接；401/406 → business+message 原文；fetch 抛异常 → transport；merge 2xx → ok；405 → business；缺失 env → gitlabCfgFromEnv null）
- [ ] **步骤 2：运行验证失败**——`bun test src/core/gitlab.test.ts` 预期 Cannot find module
- [ ] **步骤 3：实现**
- [ ] **步骤 4：运行验证通过**——`bun test src/core/gitlab.test.ts && bun run typecheck`
- [ ] **步骤 5：Commit**——`feat(gitlab): GitLab API 轻封装（建 MR/合并/项目路径解析）`

---

### 任务 2：提案工具 propose_gitlab_merge（含 git 自检 ①-⑥）

**文件：**
- 创建：`src/core/propose-gitlab-merge.ts`
- 测试：`src/core/propose-gitlab-merge.test.ts`

**Interfaces：**

```ts
export interface GitlabMergeIo {   // 全部注入：git 只读命令、决策记录、env
  runGit(cwd: string, args: string[]): { ok: boolean; stdout: string };   // 只读命令：branch/branch list/log/diff/remote
  createDecisionRecord(rec: Parameters<typeof import("./decision-store").createDecisionRecord>[0]): { id: string };
  emit(frame: object): void;
  env: { GITLAB_TOKEN?: string; GITLAB_BASE_URL?: string };
}
export function createProposeGitlabMergeTool(sessionKey: string, cwd: string, io?: GitlabMergeIo)
  // params: { title, source_branch, target_branch, summary }
  // 全部必填；source_branch === target_branch → isError
```

**自检矩阵（顺序执行，任一不过 → isError 附原因，不弹卡、不建记录）：**

| # | 检查 | git 命令（cwd=worktree） |
|---|------|--------------------------|
| ⑥ | GITLAB_TOKEN+GITLAB_BASE_URL 存在 | （io.env） |
| ⑤ | origin 指向公司 GitLab host 且 resolveProjectPath 非 null | `remote get-url origin` → resolveProjectPath |
| ① | 当前分支 == source_branch | `branch --show-current` |
| ② | source ≠ target | 参数 |
| ③ | 未推提交 > 0 | `log origin/<target>..<source> --oneline` |
| ④ | diff 文件清单非空 | `diff --name-only origin/<target>...<source>` |

**通过后冻结**：决策记录 1 项 `{ kind: "gitlab.merge_request", title: "<source> → <target>", payload: { projectPath, source, target, worktreeCwd: cwd, files: string[](≤100 截断), filesTotal: number, commits: string[]（sha+subject ≤20）, purity: "pass" } }` + ask 帧 `question = summary + "\n[source] ${source} → [target] ${target}｜提交 ${n}｜变更文件 ${m}"`。

- [ ] **步骤 1：编写失败的测试**（io 全注入 + 临时 git 仓库 fixture：`git init` 裸目录当 origin + clone 工作副本；矩阵用例：⑥缺 env 拒 / ⑤GitHub remote 拒 / ①分支不符拒 / ②同名拒 / ③零提交拒 / ④空 diff 拒 / 全过 → 决策记录 kind 与 payload.files 冻结 + ask 帧 question 含 source→target / files 超 100 截断）
  - git fixture 建法：`Bun.spawnSync("git init --bare")` + `git clone` + `git checkout -b feat` + 提交；每个测试独立 temp 目录
- [ ] **步骤 2：运行验证失败**——Cannot find module
- [ ] **步骤 3：实现**（git 调用用 node:child_process spawnSync，cwd=worktree；决策记录创建照 propose-batch.ts L48-62 的 guardedWrite 模式——本工具直接 import guardedWrite/createDecisionRecord/audit/makeAskId，与 propose-batch 同构）
- [ ] **步骤 4：运行验证通过**——`bun test src/core/propose-gitlab-merge.test.ts && bun run typecheck`
- [ ] **步骤 5：Commit**——`feat(gitlab): propose_gitlab_merge 提案工具（纯净自检+批准卡）`

---

### 任务 3：执行器分支（gitlab-exec.ts + item.note 字段）

**文件：**
- 创建：`src/core/gitlab-exec.ts`
- 修改：`src/core/yunxiao-exec.ts`（L199 的 kind 判断**前**插入 gitlab 分支；`finishItem` 以依赖句柄传入）
- 修改：`src/core/decision-store.ts`（`DecisionItem` 增 `note?: string`；`setItemStatus` 增第 5 参 `note?: string`——冻结纪律扩展为 status/externalRef/note，规格修订 1）
- 测试：`src/core/gitlab-exec.test.ts`

**Interfaces：**

```ts
// gitlab-exec.ts
export interface GitlabExecDeps {
  recordId: string;
  it: DecisionItem;                       // payload 含 projectPath/source/target/files
  operator: string;
  finish: typeof import("./yunxiao-exec").__finishItemForInject;  // yunxiao-exec 导出的注入版 finishItem（任务 3 内把私有 finishItem 包一层导出）
  runGit(cwd: string, args: string[]): { ok: boolean; stdout: string };
  gitlab: GitlabCfg | null;
  worktreeCwd: string;                    // worktree 路径（记录在 payload.worktreeCwd，提案时冻结）
}
export async function execGitlabMergeItem(d: GitlabExecDeps): Promise<"done" | "failed" | "verify">
```

**执行序（规格 §5.2 批准侧）**：复检漂移（重跑 diff --name-only，新增文件 ⊆ payload.files → 放行；出现冻结外文件 → failed「分支已漂移，请重新提案：本次变更含未冻结文件 X」）→ push（`git push origin <source>`，失败 → failed）→ createMergeRequest（business → failed；transport → verify）→ merge（business → failed；transport → verify）→ done + externalRef=mrUrl。每步 finishItem(..., note=人话原因)。

- [ ] **步骤 1：编写失败的测试**（fixture 同任务 2 的临时 git 仓库；gitlab cfg 用 fetchFn stub）
  - 漂移：批准后往 source 加一个新文件提交 → failed 且 push 未发生（断言 origin refs 不变）
  - 子集放行：新提交只改已冻结文件 → done
  - push 失败（假 origin 只读）→ failed
  - createMR business（stub 返回 406）→ failed + externalRef 为空
  - createMR transport（stub 抛异常）→ verify
  - merge business（405）→ failed + mrUrl 已在 externalRef（建成功了要可见）
  - 全过 → done + externalRef=mrUrl + note 含「已合并」
- [ ] **步骤 2：运行验证失败**
- [ ] **步骤 3：实现**（yunxiao-exec 导出注入版 finishItem + gitlab 分支；decision-store note 字段；gitlab-exec 实现）
- [ ] **步骤 4：运行验证通过**——`bun test src/core/gitlab-exec.test.ts src/core/yunxiao-exec.test.ts src/core/decision-store.test.ts && bun run typecheck`（既有 verify/failed 语义测试不得回归）
- [ ] **步骤 5：Commit**——`feat(gitlab): 批准后执行器（push→建 MR→自动合并）+ item.note 字段`

---

### 任务 4：内核接线（customTools + activeTools + 收尾提示）

**文件：**
- 修改：`src/core/agent.ts`（customTools 数组加 `createProposeGitlabMergeTool(key, cwd, emit)`——cwd 与 createSafeBash 同源；activeTools.push 追加 `"propose_gitlab_merge"`）
- 修改：`src/routes/agent.ts`（planHint 处追加收尾提示行：条件 `t.worktree` 存在 && 阶段 ∈ {testing, cased, done}，文案：「工单开发已到收尾阶段：如需合并 feature 分支，调用 propose_gitlab_merge 起草合并提案（系统会做纯净自检并弹批准卡）。不要直接 push 或在文本里征求合并确认。」）

- [ ] **步骤 1：接线**（无新逻辑，照 T3 已验证的工具工厂直接装配）
- [ ] **步骤 2：运行验证**——`bun run typecheck && bun test && bash scripts/verify.sh`
- [ ] **步骤 3：Commit**——`feat(gitlab): 提案工具接线与收尾阶段提示`

---

### 任务 5：web 卡面（投影扩展 + AskCard 明细区块）

**文件：**
- 修改：`web/src/components/chat/useDecisionDetail.ts`（投影：kind=gitlab.merge_request 时透出 `payloadHint: { source, target, files: string[], filesTotal, commits: string[] }` 与 `note`）
- 修改：`web/src/components/chat/AskCard.tsx`（`AskCardDetailItem` 增 `note?: string`、`payloadHint?`；kind=gitlab.merge_request 的 item 渲染结构化明细：source→target 显著行、文件清单折叠区（>10 条折叠）、note/externalRef 行（failed→红字原因、done→MR 链接））
- 测试：`web/src/components/chat/AskCard.gitlab.test.tsx`（vitest+RTL，仓库已有 .test.tsx 先例）

- [ ] **步骤 1：编写失败的测试**（渲染含 gitlab.merge_request item 的 AskCard：断言 source→target 文本、文件清单折叠区存在、note 红字、done 态显示 MR 链接；非 gitlab kind 不渲染该区块）
- [ ] **步骤 2：运行验证失败**——`bun run test:web`
- [ ] **步骤 3：实现投影扩展与 AskCard 区块**（纯受控组件纪律：数据全部来自 detail props）
- [ ] **步骤 4：运行验证通过**——`bun run test:web && bun test && bun run typecheck`
- [ ] **步骤 5：Commit**——`feat(gitlab): 批准卡结构化明细与失败原因上卡`

---

### 任务 6：真机验收（Gate）

无新代码；隔离实例真机走通即达标。

- [ ] **步骤 1：环境确认**——GITLAB_TOKEN/GITLAB_BASE_URL 在 kernel env（重启后 `printenv` 或一次只读 API 调用）
- [ ] **步骤 2：顺利合并**——lixb 提供安全分支对（如 smoke/test → smoke/base），真机提案→批准→MR 建立并合并→卡面 done + MR 链接
- [ ] **步骤 3：拒绝路径**——构造含意外文件的分支提案 → isError 不弹卡；忽略卡至过期 → 远端零变化
- [ ] **步骤 4：失败可见**——用无权限 token（或不可合并分支）→ failed/verify + 原因上卡
- [ ] **步骤 5：Commit（如有小修）+ Gate 汇报**

---

## 收尾

全部任务完成后：终审修复轮（全新审查者）→ 按裁决修复 → 汇报。生效依赖用户重启桌面应用（kernel 新代码 + GITLAB_* env 注入）。
