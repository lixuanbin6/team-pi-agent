# docs/ 活跃文档索引

> 归拢原则：一份现状 + 一份现行计划 + 按需 TODO；历史设计稿（DESIGN-v2~v11）仅作演进史参考，**不再是现行规范**（PLAN-v12 E 组已列归档计划）。

## 现行规范与计划（以此为准）

| 文档 | 作用 |
|---|---|
| `PRODUCT-PLAN-2026-12-12.md` | **整体产品规划**（Why/What 层）：愿景、产品原则、四阶段演进（单人工具→产品化打磨→团队平台→规范网络效应）、战略赌注、开放问题 |
| `ROADMAP-2026-12-12.md` | **优先级总览**（When 层）：Now/Next/Later 路线图 + 不做清单 + 12-12 四项拍板记录（暂缓部署/记忆评分开工/AGENTS-WS 排 Next/UI 选 dir-2） |
| `DESIGN.md` | 当前架构规范（工单流水线，工单一等公民） |
| `BATCH-EXEC-2026-12-10.md` | **现行执行清单**：六计划逐条落地核对 + 剩余项分批（批次 0 回归修复与防呆 → 批次 4 插件能力 → 批次 5 部署上线） |
| `PLAN-PLUGIN-CAPABILITY.md` | **现行计划**：插件能力补全（无界面会话的扩展承载 / 失败可见与兼容校验 / 治理类钩子进工作流 / 精选目录；PC-1~PC-4，排入 BATCH-EXEC 批次 4） |
| `PLAN-AGENTS-WS.md` | **待拍板计划**：agent 工作区产品化管理（agents/<ws> 运行时目录的 API/UI/备份；来源：工作流优化分析三层调查） |
| `PLAN-FE-BE-WORKFLOW.md` | **P1-P3 已落地**（12-09）：前后端结合工作流（星型契约锚）；遗留收硬项见 BATCH-EXEC |
| `PLAN-UI-ALIGN.md` | **U1-U3 已落地**（12-09）：WebUI 设计对齐 WaPi 设计语言；遗留字体/胶囊数据源见 BATCH-EXEC |
| `PLAN-AGENT-GOVERNANCE.md` | **G0-G7 已落地**（12-09）：智能体治理；遗留观察项见 BATCH-EXEC |
| `PLAN-CHANNEL-UPGRADE.md` | **CU-1~3 已落地**（12-09）：频道对接升级；遗留回复分片见 BATCH-EXEC |
| `PLAN-MODULE-FIX.md` | **F1/F2 已落地**（12-09）：六模块健壮性修复；F3 增强批待排期，见 BATCH-EXEC |
| `PLAN-TEAM-DEPLOY.md` | **阶段 A 已落地**（12-09）：团队化部署；阶段 B 部署上线等 §6 待拍板，见 BATCH-EXEC |
| `PLAN-SDK-UPGRADE.md` | 已全部落地（pi 1.8.0 + 双轨压缩），留作记录 |
| `UI-FLOW-DESIGN.md` | WebUI 交互流程规范 |

> 历史设计稿（DESIGN-v2~v11、PLAN-v12 全批次完成记录、v11-report）已归档至 `docs/archive/`，仅作演进史参考，不再是现行规范。

## 工程闸门与依赖自动升级

- 依赖自动升级：`.github/dependabot.yml`（G6，每周检查）——bun 生态 devDependencies 一组打包升（minor/patch，CI 绿即合）；production 逐个 PR（CI 绿 + smoke 冒烟后手动合）；**排除项**：`@earendil-works/pi-coding-agent`（引擎，锁 ~1.8.0，人工 SDK 专项）、`typebox`（锁 1.3.27，双实例教训）、`electron`/`electron-builder`（打包链，真机验证后手动合）；GitHub Actions 每周升。

## 跨计划待拍板汇总（悬而未决的决策，详见各计划原文）

| 来源 | 待拍板项 |
|---|---|
| FE-BE §7 | 存量前端票补 related：迁移脚本已就绪（默认 dry-run），是否对真实数据执行待定（技术栈与契约 schema 两项已按默认落地） |
| GOVERNANCE G1-B/C | reviewer/ops bash allowlist 名单（审计采样 1-2 周后定）；nacos_call 是否对只读角色硬禁用（BATCH-EXEC 批次 1 默认硬禁用，可否决） |
| 双拷贝发布路径 | roles/workflow「运行时权威」与 agent 批次改动（仓库侧）并存：已补 `sync-bootstrap.sh --promote` + 防丢失守卫；是否把对账并入 verify 闸门待定 |
| FE-BE P3 | 契约一致性由「软附录」升级为硬机器闸的力度（BATCH-EXEC 批次 3 前确认） |
| TEAM-DEPLOY §6 | ~~部署位置（内网 vs 公网）~~ **已拍板暂缓部署**（12-12，重启条件见 ROADMAP Later）；首批用户名单与 token 签发随部署重启再定 |
| PLUGIN-CAPABILITY §6 | 安装作用域默认值；治理类钩子是否默认对企微 / 定时会话启用；精选目录首批清单 |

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
