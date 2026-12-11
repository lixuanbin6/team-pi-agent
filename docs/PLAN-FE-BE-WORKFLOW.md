# 前后端结合开发工作流设计方案

> 状态：**P1/P2/P3 已落地**（2026-12-09 六计划批次执行：P1 12eb046 / P2 a2c130e / P3 5b775e2，前端 5675df8+6565ee9）。注意：P1 角色卡与 workflow frontend 节曾因运行时副本过期在 12-10 被同步覆盖丢失，已于 12-10 找回并发布到运行时（需重启内核生效，见 `docs/BATCH-EXEC-2026-12-10.md` 批次 0）。遗留：契约一致性硬机器闸、fanout 结构化字段、存量票补 related——见该文批次 3。
> 关联：TODO-CONTEXT-COMPACT 已兑现；本方案是 PLAN-v12 完成后的下一个大项设计。

## 1. 背景与目标

现状是后端单仓工作流：developer 写死「Java 开发者/mvn 验证」，前端仓（hlk-touch、mini-program 等）无角色位；一需求涉及多仓时只能切工作区另开票，契约靠人读 markdown、跨票一致性无机器校验。

目标：**一个需求 = 1 个后端票（契约锚）+ N 个前端票（并行消费契约）**，契约自动流转、机器校验、体验聚合友好。

## 2. 现状底座（调研确证，可直接复用）

- 阶段机 `picked(analyst,auto)→confirmed(人工)→developing(developer)→done(reviewer,机器闸VERDICT)→cased(analyst)→testing(tester,机器闸)→deployed(人工)`，不改骨架
- risk 节的 `resolveStage()` 已实现「按票类型分流阶段角色」——扩展点
- fanout 的 `fanParent + related[]` 双向关联、子票同状态机 + 门控预检——复用
- 产物 = `artifacts/<工单>/<stage>.md` + 结构化元数据；`execStage` 内联前序产物 6000 字——契约流转的现成通道
- fixLoop 的换角色接力（chatRoleFor / queueFixLoopPrompt）——保留，不引入 delegate 子代理

## 3. 借鉴原则（源自 Wa-PiAgent 调研）

| 借鉴 | 落地方式 |
|---|---|
| 角色卡句式（身份+专精领域+产出） | roles.json 全角色补 `description` 字段 |
| delegationHints 三字段（何时派/不派/收益） | 拆分清单/角色下拉排序的路由知识 |
| 「路由知识进上下文、权限进代码」分层 | LLM 只建议+人确认；门控/校验进代码 |

**明确不做**：工单会话内 delegate 子代理工具（与「产物即交接、不共享会话」哲学冲突；fixLoop 已覆盖接力场景）；RPC 子进程架构；父编排票实体。

## 4. 核心结构：星型契约锚（1 后端 + N 前端）

```
                 云效需求（父工作项）
                        │ pin 智能拆票（LLM 建议 + 人一键确认）
        ┌───────────────┼───────────────┐
        ▼               ▼               ▼
   后端票(契约锚) ──related[]── 前端票A(hlk-touch)
  hlk-be-parent   ├──related[]── 前端票B(mini-program)
        │         └──related[]── 前端票C(…)
   03-API设计.md + 结构化契约段（consumer 标注）
```

- 后端票是**契约锚**（契约天然是它的产物），N 个前端票 related[] 全指向它；不引入父编排票
- N 个前端互不依赖、完全并行，各绑自己的仓/worktree（一票一仓机制复用）
- 云效映射：一需求 = 云效父项 + 后端子项 + 各端子项，票 alias 存子项号

## 5. 四层设计

### A. 角色层
- 新增 `fe-developer`（前端开发者）：description 按句式「精通 hlk-touch/小程序技术栈、组件实现与构建验证的前端开发专家」，验证纪律按各端实际（待 §7 确认）
- `reviewer` 提示词按 project.type 参数化（后端：mvn 定向测试；前端：构建+lint+契约一致性）
- roles.json 全角色补 description（路由知识底座）

### B. 契约与门控层（核心）
1. **定向契约**：契约段每端点带 `consumers: touch, mini-program` 标注；前端票 developing 时经 related[] 拉契约段、按自身 project 过滤注入
2. **门控时序**（契约就绪 ≠ 实现完成）：
   - 前端票 developing：软依赖「后端契约段已产出」→ 自动注入；未产出提示先做页面骨架
   - 前端票 done 机器闸：构建/lint + reviewer + **契约一致性**（实际调用端点 ⊆ 该端 consumer 契约）
   - 前端票 testing：默认硬依赖「后端票 done」（可联调），**票级可跳过**（纯 UI 改动）
   - 前端票 deployed：后端 deployed 显示「就绪」标记，软提醒不硬门
3. **契约变更打标**：后端 finishArtifact 对比契约段与上一版，有差异 → 全部消费端前端票打 `contractStale` 标记 + 看板警示「⚠️ 契约已更新」+ 前端 reviewer 机器闸强制重新核对；v1 只打标不自动回炉

### C. 指派层（三层默认指派）
| 层 | 机制 |
|---|---|
| 票创建 | `POST /pin` 升级：贴云效需求 → LLM 分类（纯后端/纯前端/1+N 前后端）→ 建议全套票（后端 1 + 前端 N + related 互联指向契约锚）→ **人一键确认** |
| 阶段执行 | workflow.json 阶段 role 按 `project.type`（backend/frontend）分流——复用 resolveStage 先例 |
| fanout 拆分 | analyst 产物追加结构化拆分清单（子任务自带 role/project/consumers），fanout 支持一键建票 |

### D. 体验层
1. **需求聚合卡**：看板按 related[] 组渲染——后端 1 行 + 前端 N 行进度网格（替代正则猜前端的土法），点开看各票 verdict 徽章
2. **契约摘要可视化**：工单详情展示契约端点清单（按端过滤），reviewer FAIL 高亮不一致项
3. **角色下拉排序**：按工单上下文推荐角色置顶（chatRoleFor 先例推广）

## 6. 分期

| 期 | 内容 | 量级 |
|---|---|---|
| P1 | fe-developer 角色卡 + reviewer 按仓参数化 + 全角色补 description + 需求聚合卡 | ~1 天 |
| P2 | pin 智能拆票（LLM 建议+一键确认）+ 阶段 role 按 project.type 分流 + 定向契约注入 | 1-2 天 |
| P3 | 契约结构化段 + 契约一致性机器闸 + contractStale 打标 + analyst 驱动 fanout + 部署就绪提醒 | ~2 天 |

## 7. 实施前置确认项

- [x] hlk-touch、mini-program 各自技术栈、构建/lint 命令、有无自动化测试（决定 fe-developer 角色卡与前端机器闸形态）——**已按默认落地**（P1：fe-developer 角色卡与前端审查提示按 Vue2/Vite `build-test`、uni-app `build:mp-weixin`、`npm run lint` 写定；未另行确认，可否决）
- [x] 契约载体细节：markdown + 约定 JSON 段的具体 schema（端点/入参/出参/consumers 字段）——**已按默认落地**（P3：markdown「## API 契约」节 + `### GET /path` 小节 + `- consumers:` 属性行，漏标视为全端可见；未另行确认，可否决）
- [ ] 现有在建前端票的迁移策略（存量票是否补 related 关联）——脚本已就绪（`scripts/backfill-related.ts`，默认 dry-run，BATCH-EXEC 任务 3.3），**未对真实数据执行**，需要时由 owner 指定数据目录

## 8. 已拍板决策（2026-12-09）

- 维持双票结构（不引入父编排票实体），聚合视图基于 related[]
- 契约载体倾向 markdown + 约定 JSON 段
- 前端 testing 默认硬依赖后端 done、票级可跳过
- deployed 关联提醒为软提示
- pin 拆票保留人工一键确认（体验友好 ≠ 失去控制感）
- 不引入 delegate 子代理工具与 RPC 架构
