# docs/ 活跃文档索引

> 归拢原则：一份现状 + 一份现行计划 + 按需 TODO；历史设计稿（DESIGN-v2~v11）仅作演进史参考，**不再是现行规范**（PLAN-v12 E 组已列归档计划）。

## 现行规范与计划（以此为准）

| 文档 | 作用 |
|---|---|
| `DESIGN.md` | 当前架构规范（工单流水线，工单一等公民） |
| `PLAN-FE-BE-WORKFLOW.md` | 已拍板待实施：前后端结合工作流（星型契约锚，P1/P2/P3 分期） |
| `PLAN-AGENT-GOVERNANCE.md` | **现行计划**：智能体治理（工具边界体检/工单规模分档 light/full/记忆注入治理；快赢批 ~1 天） |
| `PLAN-TEAM-DEPLOY.md` | **现行计划**：团队化部署（一人一 token/per-user auth/工单认领本地开发先行，部署上线放最后） |
| `PLAN-SDK-UPGRADE.md` | 已全部落地（pi 1.8.0 + 双轨压缩），留作记录 |
| `UI-FLOW-DESIGN.md` | WebUI 交互流程规范 |

> 历史设计稿（DESIGN-v2~v11、PLAN-v12 全批次完成记录、v11-report）已归档至 `docs/archive/`，仅作演进史参考，不再是现行规范。

## 触发即做 TODO（条件满足才实施）

| 文档 | 触发条件 |
|---|---|
| `TODO-MEMORY-UPGRADE.md` | 记忆 > 100 条 / 注入浪费等三项 |
| `TODO-CONTEXT-COMPACT.md` | SDK 升级 1.8.x 立项 / 长会话超限真实案例 / 会话超 40 轮 |
| `TODO-v6.2.md` | v6.2 迭代遗留项 |

## 已完成任务记录

| 文档 | 内容 |
|---|---|
| `UI-FIX-TASKS-2026-12-08.md` | WebUI 交互优化第一批 #1-#6（加载态/断连横幅/Toast/刷新/date 减噪/弹层统一），已上线合并 main |
| `UI-FIX-TASKS-BATCH2-2026-12-08.md` | WebUI 交互优化第二批（模型选择器搜索化/失败回填+pending/操作收纳/键盘导航），已上线合并 main，备份 dist/ui.bak2-20261208 |
