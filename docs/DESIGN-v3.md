# team-pi-agent 设计 v3：迭代中心化（云效统一管理视图）

> 承接 [DESIGN.md](DESIGN.md)（架构/状态机）、[DESIGN-v2.md](DESIGN-v2.md)（会话控制层）。
> 本文目标：把"日常开发链路、风险修复、工单定时任务、生产/测试日志分析"收敛到**以云效迭代为统一视图**的规范化流程，让"规范、清楚、高效"可度量。

## 0. 需求 → 现状映射（差距分析）

| 原始需求 | 现状（已建成，3809 实跑验证） | 缺口 |
|---|---|---|
| 1. 日常开发链路：需求→任务→设计→开发→Jenkins→case→测试→缺陷→staging | 状态机 picked→confirmed→developing→done→cased→deployed + hlk prompts 全链 + 3809 全程实证 | Jenkins 步进（deploy 已是人工清单，可后接触发 API，暂缓） |
| 2. 修复日常风险项 | /bug prompt + ops 角色 | 无 |
| 3. 工单定时任务→生成研发工单 | scheduler 已有（cron→只读角色） | **云效写路径缺失**——只读白名单挡死 create_work_item |
| 4. 生产日志分析 | ops + es_query + schedule（已出真实报告） | 无 |
| 5. 测试日志分析 | 同 4 的基建 | schedule.json 加一条任务，配置级工作量 |
| 新增：迭代一目了然 | 看板有，不按迭代组织 | ticket 补 sprint 字段 + 看板按迭代分组 |

**真正的缺口只有 3 个**：受控写云效、迭代视图、测试日志任务。阶段0/1 的通用咨询流程不立项——现状即映射表，迭代模型即"sprint 字段"。

## 1. 缺口一：云效写路径（yunxiao-write）

唯一有设计含量的部分。

- 另建 `_shared/extensions/yunxiao-write.ts`，**不拆现有只读白名单**（3809 实跑已验证拦截 create_work_item）。
- 只放行 `create_work_item` / `update_work_item`；参数钉死 workspace.json 已有的 `yunxiao.spaceId/taskTypeId`（不许指定别的空间）。
- 触发只走 kernel 人工闸门：agent 起草 → 人 confirm → 才写入。复用 `gate: "human"`（同 confirmed/deployed 语义），在 advance 钩子里执行，不新增闸门机制。
- 拒写路径：无 workspace.json yunxiao 配置、空间不匹配、未经 confirm。

### 验证
- 未经 confirm 的写请求 → 拒绝，云效无新工单
- confirm 后 → create_work_item 成功，spaceId/taskTypeId 与配置一致
- 只读扩展的 create_work_item 拦截行为不变（回归）

## 2. 缺口二：迭代视图

- analyst 在 picked 阶段调 get_work_item 时把 `sprint.name` 写进 ticket：`upsert` 加可选字段 `sprint?`，一处改动。
- 看板加"按迭代分组/筛选"，数据来自本地 state.json，不每次拉云效。
- 回退：无迭代信息的工单落"未分组"，不阻塞。

### 验证
- pin 一个带迭代的云效工单 → state.json 出现 sprint 字段 → 看板可按迭代筛
- 本地工单（无云效）→ 落"未分组"，看板正常

## 3. 缺口三：测试日志分析

- schedule.json 加一条 task：ops 角色 + es_query.py 指向测试集群 index。
- 角色/通知/留痕全复用。零新代码。

### 验证
- 手动运行 → lastRun 有真实回复，格式同生产日志分析（【关键错误】+【代码定位】）

## 4. 规范即代码（对通用 SOP/清单阶段的替代）

规范不写成文档清单——已有更强的机制：roles.json / workflow.json / prompts 在 pi-workflows 仓库走 MR（D9），工具边界由 kernel 强制，越权即拒。人工环节只有两个，写进一页 `docs/workflow-spec.md`：

1. confirmed / deployed 人工闸门（拍板内容清单）
2. case 验收（cased 产物谁看、通过标准）

"非工具替代检查"阶段废弃：云效 MCP / ES / scheduler / state.json 留痕已覆盖可复现性。

## 5. 度量（砍到 3 个，全部可自动算）

| 指标 | 来源 |
|---|---|
| 需求交付周期 | state.json 各 stage 的 updatedAt 时间戳差 |
| 缺陷修复时长 | 云效 bug 工单状态时间（只读 MCP） |
| 发布通过率 | reviewer verdict 统计（artifacts/*.md 的 VERDICT） |

先跑一个小脚本从 state.json 出周报（cron 角色），不做看板，等指标稳定再说。

## 6. 落地方式

3 个缺口 = 3 张 team-pi-agent 自己的工单，用这套流水线开发这套流水线（每张走 picked→…→cased，天然有 artifact/审查/留痕）。规范被流程产出，而不是被文档维护。

| # | 工单 | 量 | 依赖 |
|---|---|---|---|
| 1 | yunxiao-write 闸门扩展 + advance 钩子 | ~120 行 | 无 |
| 2 | sprint 字段 + 看板迭代分组 | ~40 行 | 无 |
| 3 | 测试日志 schedule 任务 | 0 行（配置） | 无 |

## 7. 风险与回退

- yunxiao-write 误写：confirm 闸门前置 + 参数钉死 + 只读扩展拦截回归，三道防线；回退 = toggle 关掉连接器
- sprint 字段污染旧 state：可选字段，旧数据自然缺省"未分组"
- Jenkins 自动触发：明确暂缓，deployed 保持 human gate，接入等真实频率出现
