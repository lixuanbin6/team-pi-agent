# 统一决策 A 期：askUser 语义对齐（wa 契约移植）实现计划

> **面向 AI 代理的工作者：** 使用 subagent-driven-development 或 executing-plans 逐任务实现。步骤用复选框跟踪。

**目标：** 把 askUser 的等待/恢复语义对齐 wa 契约——待答从决策记录派生（历史+注册表双检）、去掉 90 秒硬超时（agent 无限等待）、多卡列表并存、待答阻塞 Composer、stale 前端派生只读态；保留本仓差异化（决策记录/授权/跨端）。

**架构：** 内核侧 ask_user 工具去掉 90s timer，无限等待（暂停/停止语义复用 pauseAsksOf）；新增 recordId 反向桥——决策 API 回答问题类记录时同步 resolve 挂起的 agent Promise（跨重启场景无 promise，答案落盘供恢复会话使用）。前端待答列表从 GET /decisions 派生（question 形态 + answers 空 + 未过期），ask 帧降级为"新卡到达"通知；多卡纵向列表 + Composer 阻塞 + stale 只读（关闭/重新发起回填 Composer 草稿，不自动发送）。

**技术栈：** Bun + TypeScript、bun test、vitest（前端）、不新增 npm 依赖。

**规格：** wa 契约 = Wa-PiAgent 仓库 askUser 实现契约（项目记忆「Wa-PiAgent 桌面端 askUser 实现契约（对比基准）」+ 本仓对话记录）；差异化保留清单见对话记录。

## 全局约束

- 内核 ask_user 无答题硬超时：挂起直至被回答（POST /ask 或决策 API）/ 会话暂停（pauseAsksOf）/ 会话销毁。
- 决策 API 回答问题类记录（items 空）成功后，必须同步 resolve 挂起的 agent Promise（反向桥）；跨重启场景无 promise，仅落盘。
- 前端待答列表真值 = GET /decisions（question 形态 + answers 空 + state pending）+ SSE 增量；ask 帧仅为通知。
- stale 前端派生：渲染中的卡对应记录 state=expired（或双检查无）→ 只读（保留问题原文，关闭 / 重新发起回填 Composer 草稿，不自动发送）。
- 待答卡可见时禁用 Composer 输入（对话契约）；全部待答关闭后恢复。
- 多卡并存：列表渲染，各自独立作答/取消；互不覆盖。
- 提交失败：保留卡与输入，错误可见，可重试；不代用户取消。
- 保留差异化：决策记录持久化、propose 批准卡、allowlist、loop guard、十态——全部不动。
- 不新增 npm 依赖；后端 bun test / 前端 vitest 各管各的后缀。

## 审查重点

1. 无限等待不泄漏：会话暂停/销毁路径必须 resolve（pauseAsksOf 覆盖）+ 决策记录仍可补答。
2. 反向桥双写一致性：POST /ask 与 POST /decisions/:id/answers 对同一记录的 answers 落盘一致（首答胜出语义不变）。
3. 前端派生与内核状态双检：渲染中的卡被别处回答（企微/另一端）→ SSE 增量后自动收卡，不出现"已答仍可点"。
4. stale 不误伤：deadline 未过的 pending 卡不得变 stale；expired 才只读。
5. 降级 ask（无 recordId，闸未就绪）仍走 POST /ask 老路，行为不回归。

## 任务

### 任务 1：内核——去 90 秒硬超时 + recordId 反向桥（1 人日）
- 修改 `src/core/ask-gate.ts`（createAskUserTool 去 timer；新增 `resolveAskByRecordId(recordId, answer)`）；修改 `src/routes/decisions.ts`（问题类记录 submitAnswers 成功后调反向桥）
- 测试：ask-gate.test.ts 重写等待语义（无限挂起/pause resolve/反向桥 resolve/答案落盘）；decisions.test.ts 增补（回答问题记录 → 挂起 promise resolve）
- 步骤：失败测试 → 红 → 实现 → 绿 → 全量回归 → Commit `feat(decision): askUser 无限等待与 recordId 反向桥`

### 任务 2：前端——待答派生列表 + Composer 阻塞 + stale 只读（1.5 人日）
- 修改 `web/src/components/chat/AskCard.tsx`（+stale 只读态：关闭/重新发起回调）、新增 `useAskFeed`（派生：GET /decisions question pending → AskCard 列表；pi:decision 增量；ask 帧仅触发刷新）、修改 `Chat.tsx`/`ConvsPage.tsx`（列表渲染替换单卡、Composer 阻塞、重新发起回填 Composer 草稿）
- 测试：AskCard stale 只读用例、useAskFeed 派生/增量/多卡用例、Composer 阻断联动用例
- 步骤：失败测试 → 红 → 实现 → 绿 → 全量 → Commit `feat(web): 待答派生列表与 Composer 阻塞`

### 任务 3：A 期集成验收（0.5 人日）
- 新增 `src/core/decision-aska.integration.test.ts`：重启后回答（无 promise，落盘生效）、多卡并存各自作答、反向桥 resolve、暂停 resolve、stale 派生（前端逻辑纯函数部分）
- 验收 = 通过条件全绿 + 全量回归 → Commit `test(decision): A 期语义集成验收`

## 责任与时间
A 期合计 3 人日（任务 1 控制者内联：内核语义深度上下文在本会话；任务 2 子代理实现 + 独立审查；任务 3 验收）。B 期（提交四态/草稿分离/折叠条/切会话问号）待 A 期验收后另立计划。

## 部署注意
纯后端+前端改动均需：build:web（前端有改）+ 重启桌面应用（WaPiKernel 重载 kernel.ts；launchd kickstart 亦可——当前托管方为 launchd）。
