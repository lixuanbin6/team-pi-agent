# docs/ 活跃文档索引

> 归拢原则：一份现状 + 一份现行计划 + 按需 TODO；历史设计稿（DESIGN-v2~v11）仅作演进史参考，**不再是现行规范**（PLAN-v12 E 组已列归档计划）。

## 现行规范与计划（以此为准）

| 文档 | 作用 |
|---|---|
| `DESIGN.md` | 当前架构规范（工单流水线，工单一等公民） |
| `PLAN-FE-BE-WORKFLOW.md` | 已拍板待实施：前后端结合工作流（星型契约锚，P1/P2/P3 分期） |
| `PLAN-UI-ALIGN.md` | **现行计划**：WebUI 设计对齐 WaPi 设计语言（token 基建/组件语言/交互升级，U1-U3 分期） |
| `PLAN-AGENT-GOVERNANCE.md` | **现行计划**：智能体治理（工具边界体检/工单规模分档 light/full/记忆注入治理；快赢批 ~1 天） |
| `PLAN-CHANNEL-UPGRADE.md` | **现行计划**：频道对接升级（会话映射治串味/排重/入 WAL/Adapter 抽象；CU-1 建议先于 TEAM-DEPLOY 阶段 A） |
| `PLAN-MODULE-FIX.md` | **现行计划**：六模块健壮性修复（F1 崩溃与安全硬伤/F2 一致性可观测/F3 增强） |
| `PLAN-TEAM-DEPLOY.md` | **现行计划**：团队化部署（一人一 token/per-user auth/工单认领本地开发先行，部署上线放最后） |
| `PLAN-SDK-UPGRADE.md` | 已全部落地（pi 1.8.0 + 双轨压缩），留作记录 |
| `UI-FLOW-DESIGN.md` | WebUI 交互流程规范 |

> 历史设计稿（DESIGN-v2~v11、PLAN-v12 全批次完成记录、v11-report）已归档至 `docs/archive/`，仅作演进史参考，不再是现行规范。

## 工程闸门与依赖自动升级

- 依赖自动升级：`.github/dependabot.yml`（G6，每周检查）——bun 生态 devDependencies 一组打包升（minor/patch，CI 绿即合）；production 逐个 PR（CI 绿 + smoke 冒烟后手动合）；**排除项**：`@earendil-works/pi-coding-agent`（引擎，锁 ~1.8.0，人工 SDK 专项）、`typebox`（锁 1.3.27，双实例教训）、`electron`/`electron-builder`（打包链，真机验证后手动合）；GitHub Actions 每周升。

## 跨计划待拍板汇总（悬而未决的决策，详见各计划原文）

| 来源 | 待拍板项 |
|---|---|
| FE-BE §7 | hlk-touch / mini-program 技术栈与验证手段；契约 JSON 段 schema；存量前端票迁移策略 |
| GOVERNANCE §6 | light 档判断权（人选 vs LLM 建议+确认）；full 档云效父子任务改确认制（建议改） |
| TEAM-DEPLOY §6 | 部署位置（内网 vs 公网）；首批用户名单与 token 签发；与 FE-BE 的实施顺序 |

## 触发即做 TODO（条件满足才实施）

| 文档 | 触发条件 |
|---|---|
| `TODO-MEMORY-UPGRADE.md` | 记忆 > 100 条 / 注入浪费等三项 |
| `TODO-CONTEXT-COMPACT.md` | SDK 升级 1.8.x 立项 / 长会话超限真实案例 / 会话超 40 轮 |
| `TODO-v6.2.md` | v6.2 迭代遗留项 |

## 功能模块体检报告

| 文档 | 范围 |
|---|---|
| `GOVERNANCE-AUDIT-2026-12-09.md` | 逐角色×工具×硬编码全量核对（G0，治理计划前置） |
| `MODULE-AUDIT-2026-12-09.md` | 六模块管理面体检：定时任务/供应商/技能/MCP/记忆/知识库（横切结论：「有读无写/有写无诊」） |

## 已完成任务记录

| 文档 | 内容 |
|---|---|
| `UI-FIX-TASKS-2026-12-08.md` | WebUI 交互优化第一批 #1-#6（加载态/断连横幅/Toast/刷新/date 减噪/弹层统一），已上线合并 main |
| `UI-FIX-TASKS-BATCH2-2026-12-08.md` | WebUI 交互优化第二批（模型选择器搜索化/失败回填+pending/操作收纳/键盘导航），已上线合并 main，备份 dist/ui.bak2-20261208 |
