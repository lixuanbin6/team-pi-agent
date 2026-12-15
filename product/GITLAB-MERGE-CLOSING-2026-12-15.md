# GitLab 合并收尾 — 设计文档（pi 工作流收尾环节）

**状态**: Draft（待批准）
**作者**: Alex（产品经理）
**日期**: 2026-12-15
**决策记录**: 2026-12-15 与 lixb 对齐——① 批准卡「批准」= 建 MR **并自动合并**（结果等价于既往直推）；② target_branch 由模型从工单上下文推断、卡上展示 source→target 供确认；③ 提案工具**写角色恒注册**（同 set_plan 模式）。同日建造者检查后 PM 裁决 4 项（详见 §5.3 后半）——含 V1 不动 web 端（待 lixb 核对）。

---

## 1. 意图与背景（为什么做）

pi 工单工作流（picked→confirmed→developing→testing→deployed）目前**没有合并收尾环节**：功能代码写完后，「feature 分支 → 远端 → MR 合并」是流程外动作——要么用户手工在 GitLab 平台操作，要么黑盒直推受保护分支（prestg 直推即为最后一次此类操作）。

要把它收进工作流：

1. **在 pi 上直接完成**：agent 在工单收尾时自己起草合并提案、执行建 MR 与合并，用户不碰 git 命令
2. **可感知、可否决**：合并动作必须走批准卡（ask 帧 + 决策记录）——用户在卡上看到 source→target、提交清单、diff 文件清单，批准才执行；未批准（忽略/过期）零写入
3. **防污染前提内建**：提案侧强制做纯净自检（diff 文件清单冻结进决策记录），混入非功能文件的提案**直接拒绝、不弹卡**

GITLAB_TOKEN / GITLAB_BASE_URL 已配置于 .env（内核启动时经 load-env 注入）。既往直推（结果等价）不再发生。

## 2. 现状事实（2026-12-15 侦察）

- **模板**：`src/core/propose-batch.ts`（79 行）——提案工具 → `guardedWrite(createDecisionRecord(...))` 冻结清单 → emit ask 帧（批准卡）→ 用户批准 → approveItems 三闸执行（存活/名单/过期/清单四重核验）→ guardedWrite 执行器按 kind 分发。GitLab 合并照此模式新增一种 kind
- **凭据可达**：`load-env.ts` 启动最早期加载 `WF_ROOT/.env` + 父目录 `.env` → kernel 进程（含批准后执行路由）可读 `GITLAB_TOKEN`
- **MR 目标仓库免配置**：工单 worktree cwd 即业务仓库检出，`git remote get-url origin` → `https://git.meiguanjia.net/gitlab/hlk/hlk-be-parent.git` → projectPath=`gitlab/hlk/hlk-be-parent`（URL-encode 后调 API）
- **决策记录 kind 现状**：仅 `yunxiao.create|yunxiao.update`（工具侧 KINDS 校验 + 执行器按 kind 分发）——需扩展 `gitlab.merge_request`
- **工作流阶段**：7 阶段（picked/confirmed/developing/cased/testing/done/deployed），developer 绑 developing、tester 绑 testing

## 3. 目标 / 非目标 / 反目标

**目标**
- `propose_gitlab_merge` customTool：写角色恒注册（agent.ts customTools + activeTools.push，同 set_plan 模式）
- 提案侧只读 + 冻结：git 状态自检（当前分支、未推提交、diff 文件清单、source≠target）→ 全过才创建决策记录（kind=`gitlab.merge_request`）并弹卡
- 批准后执行器：push source → 建 MR → 自动合并 → MR web_url 回写决策记录
- 失败语义：任何一步失败 → item 置 failed + 原因回写卡/决策列表（不静默、不自动重试）
- 收尾阶段提示：工单处于 testing/cased/done 且 worktree 有未推提交时，planHint 式提醒模型可起草合并提案

**非目标（本次不做）**
- 不做 MR 生命周期管理（关闭/重开/评论、pipeline 状态轮询）
- 不做 GitHub PR（本工具只服务公司 GitLab 业务仓库；team-pi-agent 仓库 origin 是 GitHub，不在范围）
- 不做多仓库/批量合并提案
- 不做 token 自动轮换/多账号

**反目标（做到了也算失败）**
- 提案侧出现任何写操作（push/建 MR 必须在批准后）
- 纯净自检不过（diff 含意外文件）还弹卡
- diff 为空、source==target、当前分支≠source 时提案成立
- origin 不指向公司 GitLab 的会话（如 __global__、GitHub 仓库会话）弹出提案卡
- 字面文本确认替代批准卡（沿用统一决策阶段三裁决）

## 4. 约束

- GitLab API 凭据：`GITLAB_TOKEN`（需 api scope + 目标分支 merge 权限——权限不足时执行失败回写原因，不重试）
- 复用统一决策基建：决策记录/批准卡/approveItems 四重核验/audit 埋点，不另起审批通道
- 会话侧零写能力局面不变：提案工具只读 + 冻结；执行只发生在批准后的 kernel 侧路由
- 单文件HistFile 原子写等既有约束不受影响（本功能不触碰会话历史）

## 5. 实现方案（已选定）

### 5.1 备选与选择理由

| 方案 | 描述 | 结论 |
|------|------|------|
| **A. 复刻 propose-batch 模式（选定）** | 提案工具 + 决策记录 + 批准卡 + 执行器按 kind 分发；GitLab 调用封装为 `core/gitlab.ts` | ✅ 审批/可感知/审计基建零新增，安全局面不变 |
| B. ask_user + 模型下轮调 execute 工具 | 字面确认语义，无冻结清单与四重核验 | ❌ 违背统一决策阶段三裁决（字面确认不签发授权） |
| C. 独立脚本/cron 黑盒执行 | 不可感知 | ❌ 与意图直接冲突 |

### 5.2 数据流

**提案侧（模型调用，只读 + 冻结）**：

```
模型调 propose_gitlab_merge({ title, source_branch, target_branch, summary })
  ↓ 定位 repo：session cwd（agent.ts 创建工具处 cwd 在作用域内）= 工单 worktree
  ↓ 自检（任一不过 → isError 返回模型，附原因，不弹卡）：
    ① 当前分支 == source_branch
    ② source ≠ target
    ③ 未推提交数 > 0（git log origin/target..source --oneline）
    ④ diff --name-only target...source 文件清单非空
    ⑤ origin remote 指向公司 GitLab host 且可解析 projectPath（防在 GitHub/共享 repo 会话越界写——建造者检查裁决）
  ↓ 冻结进决策记录：{ repoRemote→projectPath, source, target, title,
    commits: [sha+subject], files: [diff 清单], purity: "pass" }
  ↓ guardedWrite(createDecisionRecord({ kind: gitlab.merge_request, ... }))
  ↓ emit ask 帧（批准卡：source→target + 提交数 + 文件数 + summary）
```

**批准侧（approveItems 执行器新增 `gitlab.merge_request` 分支）**：

```
用户在卡上点批准
  ↓ ⓪ 复检漂移：重跑 diff --name-only target...source，与冻结清单比对
    —— 新增文件 ⊆ 冻结清单 → 放行（批准前补 fix commit 属正常场景）
    —— 出现冻结外文件 → status=failed「分支已漂移，请重新提案」（防污染核心，绝不带病 push）
  ↓ ① git push origin <source>（cwd=worktree）
  ↓ ② POST /projects/:projectPath/merge_requests { source_branch, target_branch, title, description=summary }
  ↓ ③ 轮询 merge_status（≤3 次 × 2s）→ 可合并则 PUT /merge（自动合并）
  ↓ ④ 回写：item.status=done + item.externalRef=MR web_url；失败时 item.status=failed/verify + item.note=错误原文（新字段，投影与 AskCard 消费）
  失败语义（沿用决策基建既有裁决，修正本文初稿）：
    —— 确定性失败（4xx、权限、冲突、漂移）→ status=failed + 原因，显式重批可重跑
    —— 结果未知（超时/连接中断）→ status=verify，绝不自动重发（防重复建 MR——重批会再建一个）
```

### 5.3 关键设计决策（含取舍）

| 决策 | 理由 | 代价 |
|------|------|------|
| push 放批准侧，提案侧零写 | 提案零写是既有安全局面（会话侧无写工具）；推分支本身是写操作 | 推送失败在批准后才暴露（回写 failed 可见） |
| projectPath 从 git remote 解析，不进配置 | 零配置；worktree 本来就钉定业务仓库 | 仓库迁移/改名时需重新提案（低频） |
| 批准 = 建 MR + 自动合并（lixb 选定） | 与既往直推「结果等价」；发版/收尾一步到位 | main 受保护时 merge API 需 token 有相应权限；权限不足走 failed 回写 |
| target 由模型推断 + 卡上确认 | 灵活覆盖 feature→prestg、prestg→main 两种场景，不预置映射表 | 模型推断错误依赖卡上人工把关（卡面显著展示 source→target） |
| 决策记录 deadlineAt 48h（同 propose-batch） | 过期不批准 = 放弃合并，零副作用 | 无 |
| 失败不自动重试（V1） | GitLab 失败原因多样（权限/冲突/网络），盲重试有副作用风险 | 需人工查看原因后重新提案 |
| **动 web：卡面明细完整**（建造者检查 Q1，lixb 选定） | AskCard 为 kind=gitlab.merge_request 渲染结构化明细区块（source→target、提交清单、文件清单折叠区）；失败原文经 item.note 上卡；MR 链接（externalRef）在终态展示。投影扩展相应字段 | 新增一块前端工作（AskCard + 投影），范围+1 |
| **执行前复检漂移**（Q2 裁决）：文件子集放行、超集拒绝 | 精确对准「污染」定义：混入冻结外文件才拒绝；批准前补 fix commit（改已冻结文件）放行附注 | 纯粹按提交数拒绝会误伤正常补 commit 场景 |
| **结果未知 → verify 不 failed**（Q3 裁决，修正本文初稿「一律 failed」） | 沿用决策基建既有裁决：verify+重批会重复建 MR，副作用大于语义洁癖 | 无（框架既有纪律） |
| **自检⑤ host 限定**（Q4 裁决） | 一行 host 判断堵住越界写（GitHub 会话批准后会先真推 GitHub 再撞 404） | 无 |

### 5.4 收尾阶段提示

`routes/agent.ts` planHint 处追加独立提示行：工单有 worktree、当前分支非集成分支、且有未推提交时（阶段 testing/cased/done），注入：

> 「工单开发已到收尾阶段：如需合并 feature 分支，调用 propose_gitlab_merge 起草合并提案（系统会做纯净自检并弹批准卡）。不要直接 push 或在文本里征求合并确认。」

## 6. 技术考量

**涉及文件**：

| 文件 | 改动 |
|------|------|
| `src/core/propose-gitlab-merge.ts`（新建） | 提案工具：git 自检 + 冻结 + 决策记录 + ask 帧 |
| `src/core/gitlab.ts`（新建） | GitLab API 轻封装：createMR / merge / 项目路径解析（fetch + token header） |
| `src/core/decision-store.ts` / approveItems 执行器 | kind 集合扩展 `gitlab.merge_request` + 执行分支（push → createMR → merge → 回写） |
| `src/core/agent.ts` | customTools + activeTools 追加 `propose_gitlab_merge`（cwd 传入） |
| `src/routes/agent.ts` | 收尾阶段提示行 |
| `web/src/components/chat/useDecisionDetail.ts` | 投影扩展：kind=gitlab.merge_request 时透出 payload 摘要（source/target/files/commits）+ item.note（失败原因） |
| `web/src/components/chat/AskCard.tsx` | kind=gitlab.merge_request 渲染结构化明细区块：source→target 显著展示、文件清单折叠区（≤100 条）、失败原因/MR 链接行 |
| 测试 | 自检规则（四条全不过矩阵）、执行器分支（mock GitLab API）、提案冻结内容 |

**已知风险**：

| 风险 | 可能性 | 影响 | 缓解 |
|------|--------|------|------|
| GITLAB_TOKEN 权限不足（api scope / merge 权限） | Medium | High（收尾失败） | 执行失败原因回写卡面；上线前用真实仓库验证一次权限 |
| worktree git push 凭据缺失 | Medium | High | 失败回写；批准卡描述注明「将使用本机 git 凭据推送」 |
| 模型 target 推断错误 | Medium | Med | 卡面显著展示 source→target；批准即人工把关 |
| MR 有冲突（merge_status=conflict） | Medium | Med | 轮询超限 → item failed +「需人工解决冲突」回写 |
| 大仓库 diff 清单过长撑爆决策记录 | Low | Low | 文件清单截断至 100 条 + 汇总数 |

**待解决问题（开发前必须解决）**：
- [ ] GITLAB_TOKEN 实际 scope/权限验证（用真实仓库跑一次只读 API）—— Owner: lixb —— Deadline: 开工前
- [ ] 冒烟用安全的 source/target 对（真实仓库上不能拿业务分支试合并）—— 建议：GitLab 上建 `smoke/*` 临时分支对，或指定一个允许试合并的仓库 —— Owner: lixb —— Deadline: 验收前

## 7. 发布顺序

单阶段交付（工具 + 执行器 + 提示一体），Gate = 真机冒烟：

| 步骤 | 内容 | 通过标准 |
|------|------|----------|
| 实现 | 全链路（提案→自检→卡→批准→push→MR→merge→回写） | 行为级测试全绿 + typecheck |
| 冒烟 | 隔离或安全的 source/target 对真机走一遍 | 卡面信息完整；批准后 MR 建立并合并；链接回写 |
| 验收 | 拒绝路径（意外文件/未批准/权限失败） | 全部零写入、原因可见 |

回滚：revert 单提交即可（新文件 + 两处小接线），无数据迁移。

## 8. 用户故事与验收标准

**Story 1 顺利合并**：Given 工单 worktree 有未推的 feature 提交，When 模型调 `propose_gitlab_merge` 且用户批准，Then MR 创建并自动合并，决策记录 item=done 且含 mrUrl。
**Story 2 污染拦截**：Given diff 含计划外文件（如 dist 产物），When 模型提案，Then isError + 原因（意外文件清单），无卡无写。
**Story 3 执行失败可见**：Given 确定性失败（token 权限不足/MR 冲突/分支漂移），When 用户批准，Then item=failed + GitLab 错误原文写入 item.note 并上卡展示，无静默；Given 结果未知（超时），Then item=verify + 提示人工核对 GitLab，绝不自动重发。
**Story 4 未批准零写入**：Given 卡被忽略至过期，Then 远端无任何分支/MR 变化。

## 9. 留给建造者决定

- `core/gitlab.ts` 的 API 封装形态与错误归类
- 轮询 merge_status 的具体节奏（建议 ≤3 次 × 2s）
- MR description 模板细节
- `remove_source_branch` 默认值（建议 false，保守）
- 测试组织方式（mock GitLab fetch 的形态）

## 10. 附录

- 模板参照：`src/core/propose-batch.ts`（同构：冻结→卡→三闸→回写）
- 防污染纪律：长期记忆「功能分支防污染纪律」（add 白名单 / worktree 隔离 / diff 自检 / rebase 不 merge）
- 本设计由终审修复轮引出的存量发现（工具可见性语义）直接受益：新工具注册时同步追加 activeTools
