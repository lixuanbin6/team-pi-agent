# 计划卡重设计 — 设计文档

**状态**: Draft（待批准）
**作者**: Alex（产品经理）
**日期**: 2026-12-15
**决策记录**: 2026-12-15 与 lixb 对齐——形态方向选 **方案 A（钉顶活跃条 + 历史收条）**，数据层选 **工具调用上报 + 持久化**。同日建造者检查后拍板——历史 chip 锚点选 **历史标记**，活跃计划 **跨回合存活**（推翻「新回合不复用旧卡」旧决策）。

---

## 1. 意图与背景（为什么做）

任务计划卡当前实现存在两类根本问题，用户（lixb）明确反馈「实现得太差」：

### 数据层（根因）
计划完全寄生在 LLM 回复文本的 `PLAN:/STEP n` 约定格式上，靠每轮注入的 planHint 系统提示求模型重发。由此产生：

- **假完成**：`agent_end` 时不论步骤真假一律强制全勾，进度失真
- **误报推进**：`advancePlanK` 用「正文包含步骤文本 ≥4 字子串」猜测 doing，说「不做 X」也会把 X 标成进行中
- **失忆**：kernel 侧 `lastPlanOf` 是进程内存 Map，前端 planBuf 只累积本次 SSE 连接——重启/刷新即丢
- **失败态缺失**：CSS 写了 `.fail` 但全链路没有 fail 通路
- **中断即假完成**：用户中途停止 agent，计划照样全勾（watchdog 已有 `markAborted` 但计划卡不消费）

### 架构与视觉层
- 前后端两套逐行复制的 parse/merge/advance 函数（`web/src/components/PlanCard.tsx` 与 `src/core/plan-card.ts`），已开始漂移
- Chat.tsx 与 ConvsPage.tsx 两处重复接线（各自的 plan state + useStream + 恢复逻辑）
- 同一张卡两条渲染路径（React 实时卡 / HTML 字符串历史卡），无障碍残缺
- 视觉问题（对照 2026-12-15 截图）：空态占位符裸奔（`<一句化任务名>`、`<做什么>` 直接渲染）、0% 时进度条不可见、`0/2` 与 `0%` 冗余、图标语义像汉堡菜单、步骤无编号、折叠入口藏右下角、层级扁平、颜色不承载状态语义、暗底贴暗底对比不足
- git log 至少 6 次 `fix(ui)` 补丁（双卡、sticky 盖正文、dock 重复、进度不推进）——补丁摞补丁的演进史

**这张卡的职责**：在扫一眼的 2 秒内回答 4 个问题——在做什么？到哪一步了？做得真不真？完没完/砸没砸？现状 4 个都答不好。

---

## 2. 目标与成功指标

| 目标 | 指标 | 基线 | 目标值 | 度量窗口 |
|------|------|------|--------|----------|
| 进度真实 | 回合结束卡面状态与实际任务完成一致率（抽检 20 例人工核对） | 无法确认（强制全勾） | ≥ 95% | Phase 1 上线后 2 周 |
| 中断诚实 | 用户中途停止时显示「已中断」而非全勾 | 0%（一律全勾） | 100% | Phase 1 上线即验 |
| 状态恢复 | 应用重启/刷新后活跃计划恢复 | 丢失 | 100% | Phase 1 上线即验 |
| 不再打补丁 | 「双卡/盖正文/进度不推进」类 fix(ui) 提交 | 6 次/数月 | 0 次 | 上线后 4 周 |
| 活跃可见性 | 活跃计划无需滚动即可见 | 需滚动定位 | 100%（钉顶保证） | Phase 2 上线即验 |
| 历史收敛 | 历史计划在消息流中的占用高度 | 整卡（~200px） | ≤ 32px/条 chip | Phase 2 上线即验 |

---

## 3. 目标 / 非目标 / 反目标

**目标**
- 计划成为 kernel 侧结构化持久实体，模型通过工具调用显式上报进度
- 活跃计划钉顶展示，历史计划收成一行 chip
- 单一 plan store、单一渲染路径，Chat.tsx / ConvsPage.tsx 共享
- 打通 `failed` 与 `aborted` 状态

**非目标（本次不做）**
- 不做多计划并行展示——一个会话同时只有一个活跃计划（新一轮 set_plan 即归档旧计划）
- 不做用户手动编辑步骤的功能
- 不做跨会话任务看板/汇总视图
- 不做步骤级备注、依赖关系、负责人等项目管理化功能
- 不推翻 2026-11-13 选定的「工位仪表」视觉语言（深底/琥珀主色/等宽数字），只做布局与层次重排

**反目标（技术上能做到但算失败的东西）**
- **任何猜测出来的进度**：宁可显示「未知/未上报」，绝不靠正文子串猜 doing、绝不回合结束自动补勾
- **为美观隐藏失败/中断**：failed/aborted 必须与 completed 一样是一等公民状态

---

## 4. 约束

- 技术栈不变：web/ 前端（React + Vite）、src/ 后端（Bun kernel）、SSE 流式协议
- 两条入口页（Chat.tsx、ConvsPage.tsx）都必须保留功能，且必须收敛到共享实现
- 兼容存量：历史消息里已落盘的 `PLAN:/STEP` 文本仍可渲染（走降级路径，渲染为 chip）
- 视觉语言延续「工位仪表」，不引入新设计体系

---

## 5. 实现方案（已选定）

### 5.1 备选方案与选择理由

| 方案 | 描述 | 优势 | 劣势 | 结论 |
|------|------|------|------|------|
| **A. 钉顶活跃条 + 历史收条 + 工具上报**（选定） | 活跃计划钉在聊天区顶部紧凑条，历史收成 chip；数据层结构化 | 解决空间侵占；活跃状态永远可见；进度真实 | 需要新布局锚点；改变模型交互契约 | ✅ 2026-12-15 选定 |
| B. 内嵌卡只修细节 | 保持消息流内嵌形态，修空态/编号/折叠/对比度 | 工作量最小 | 治标不治根：假进度、失忆、双实现全保留；长会话历史卡叠罗汉 | 否 |
| C. 右侧常驻任务坞 | 侧栏常驻显示活跃任务 | 可见性最强 | 布局改动最大，窄窗口适配成本高，两页都要动 | 否（可作远期演进） |

数据层备选：保留文本协议仅修补（改动小但强制全勾/误报的造假冲动仍在，模型措辞漂移问题无解）——否；本轮不动数据层——否。

### 5.2 轨 1：数据真相层

**数据模型**（kernel 侧）：

```ts
type StepStatus = 'pending' | 'doing' | 'done' | 'failed';
interface PlanStep { n: number; text: string; status: StepStatus }
type PlanStatus = 'active' | 'completed' | 'failed' | 'aborted';
interface Plan {
  id: string;
  title: string;
  steps: PlanStep[];
  status: PlanStatus;
  createdAt: number;
  updatedAt: number;
}
```

**状态机**：
- 步骤：`pending → doing → done`；`doing/pending → failed`；failed 不可逆（V1 不做 retry）
- 计划：`active → completed`（全部 done）/ `failed`（任一步 failed）/ `aborted`（用户中止）
- 新回合 `set_plan` 时，旧活跃计划自动按当时真实状态归档（不全勾）

**工具契约**（暴露给模型）：
- `set_plan({ title, steps: string[] })`：创建或整体替换当前回合活跃计划，步骤全部置 pending
- `update_step({ n, status })`：更新单步状态，n 从 1 开始；更新即持久化并 SSE 广播
- 更新 planHint：不再是「每步重发 PLAN 块」，改为「创建计划用 set_plan，每步状态变化时调 update_step」

**删除项（造假源头）**：
- 删除 `agent_end` 强制全勾逻辑
- 删除 `advancePlanK` 子串命中猜测（保留序贯解析中显式 `done/doing` 标记的识别）
- planHint 不再要求文本重发完整计划块

**降级路径**：模型未调工具但正文含 `PLAN:/STEP` 文本 → 仍解析（沿用现有 parse 函数，仅认显式 done/doing 标记）并转成结构化 Plan 存储与渲染，保证旧模型/异常路径不空白。

**降级路径保留泛化卡保护（建造者检查后由 PM 拍板）**：降级 = 「转换 + 合并」，非纯转换。保留现 `mergePlan`/`mergePlanK` 中「1 步泛化完成卡不顶替多步主计划」的合并规则——模型收尾爱发 `PLAN: 执行计划 / STEP 1 done` 这类单步泛化卡，若照字面逐条转存为独立 Plan，会精确复现 git log 已修过的「1/1 卡顶掉 4 步主计划」老 bug，且该格式高发。

**中断处理**：watchdog `markAborted` 后，kernel 将活跃计划置 `aborted` 并广播；已完成步骤保留真实状态。

**归档与历史 chip 锚点（lixb 拍板：历史标记）**：
- 归档时机（满足其一）：(a) 新 `set_plan` 到来时，旧活跃计划按当时真实状态归档；(b) 计划进入终态（completed/failed/aborted）后，下一次用户发送消息时收为 chip
- 锚点机制：归档时 kernel 向会话历史 append 一条轻量计划标记（含 plan id、归档时刻、终态快照），chip 渲染在标记处；历史文件自包含、离线可渲染
- 此决策需动 history 文件格式（追加标记），md.ts / Bubble 渲染路径消费该标记

**持久化**：计划随会话持久化（具体载体——会话 JSON 附件 / sqlite——留给建造者定，见 §8）；会话打开时随会话元数据/恢复接口返回活跃计划与历史计划归档。

**SSE 协议**：`plan` 帧保留，payload 从重序列化 lines 数组改为结构化 Plan JSON；帧带 `updatedAt`，前端 store 按时间戳单调合并（防与 delta 流交错的竞态）。

**前端收敛**：新建单一 plan store（实现形态留给建造者定），Chat.tsx 与 ConvsPage.tsx 共用；PLAN 行的剥离散落 4 处（MessageList.hide / Bubble.stripPlanFromText / md.ts.planCardHtml / useStream.strip）收敛进 store/单一工具模块。现有「源码字符串断言」守卫测试改写为行为级测试。

### 5.3 轨 2：形态重设计（方案 A）

**活跃计划条（钉顶）**：
- 位置：钉在聊天区顶部或输入框上方（二选一，Phase 2 前用 HTML 原型 spike 实测定夺，见 §7）
- 形态：单行紧凑条（高 ~44px）：`状态图标 + 计划标题 + 当前步骤名 + 迷你进度条（保留可见 track）+ x/N + 展开箭头`
- 点击展开：浮出完整步骤列表（编号；当前步骤琥珀高亮 + 脉冲；done 绿勾置灰；failed 红色 +「失败」标注；pending 置灰空心圈）
- 空态：模型尚未 set_plan 时**不渲染任何卡**（宁可缺卡不可假卡）；set_plan 但无标题时用 skeleton 占位
- 进行中条带 `data-live` 与 `aria-live="polite"`；展开/收起 chevron 位于条右侧、带 `aria-expanded`

**活跃条生命周期（lixb 拍板：跨回合存活）**：
- active 态跨回合存活：用户在任务进行中追问其他内容，活跃条保留钉顶，直到新 `set_plan` 归档
- 终态（completed/failed/aborted）条保留钉顶展示终态，在下一次用户发送消息时收为历史 chip
- **明确推翻**现状守卫测试固化的「新回合不复用旧卡」决策（`routes/agent.ts` L225 lastPlanOf.delete、Chat.tsx send 时 setPlan(null)、queue-plan.test.ts 轮询断言）——持久化 + 钉顶形态下滞留成本已消失，而长任务跨多轮对话是真实场景；守卫测试按新生命周期改写

**历史计划 chip**：
- 消息流内原整卡位置收成一行 chip（高 ≤32px）：`✓ 4/4 · 标题`（completed 绿）/ `✗ 2/4 · 标题`（failed/aborted 红）/ `⏸ 1/4 · 标题`（aborted 灰，图标区分 failed）
- 点击展开详情浮层（交互实现留给建造者定）
- 降级解析出的旧文本计划同样渲染为 chip

**卡内/条内视觉细节修正**：
- 图标换为真正的清单/进度 SVG，颜色随计划状态（active 琥珀 / completed 绿 / failed 红 / aborted 灰）
- 去掉 `0/2` 与 `0%` 冗余，只保留 `x/N` + 进度条
- 提高卡片与聊天背景对比（边框/底色亮度差 ≥ 一档）
- 标题层级高于步骤正文（字号/字重/亮度拉开）

---

## 6. 技术考量

**涉及文件**（2026-12-15 代码调查确认）：

| 文件 | 现状职责 | 本次改动 |
|------|----------|----------|
| `src/core/plan-card.ts` | kernel 侧解析/合并/推进纯函数 + 内存 Map | 重写为结构化实体 + 工具处理 + 持久化；删猜测/强制全勾 |
| `src/core/agent.ts` (L488–548) | message_end 解析→SSE emit；agent_end 强制全勾 | 改为消费工具调用事件；删强制全勾；abort 置态 |
| `src/routes/agent.ts` (L248–251) | planHint 注入 | 改写提示为工具用法 |
| `src/core/watchdog.ts` / `ticket-queue.ts` | markAborted 标记 | 计划卡消费 abort → aborted 态 |
| `web/src/components/PlanCard.tsx` | 类型/解析/合并/React 卡/HTML 字符串双路 | 拆分：类型进共享模块、HTML 路收敛、React 重写为活跃条 + chip |
| `web/src/components/chat/useStream.ts` | delta 流式解析 planBuf + plan 帧 | 改为消费结构化 plan 帧 → 单一 store |
| `web/src/components/Chat.tsx` / `ConvsPage.tsx` | 两套重复 plan state | 收敛到共享 store，删除各自的恢复/清理逻辑 |
| `web/src/components/chat/MessageList.tsx` / `Bubble.tsx` | hidePlan / stripPlanFromText | 剥离逻辑收敛；chip 锚定渲染 |
| `web/src/md.ts` | 历史消息 HTML 字符串卡 | 渲染为 chip；修正过时注释（12s 消失机制已不存在） |
| `web/src/style.css` (L650–699) | `.plan-card` 样式 | 新增活跃条/chip 样式；启用 fail 态；修正对比度 |
| `web/src/components/queue-plan.test.ts` | 源码字符串断言守卫 | 改写为行为级测试 |

**已知风险**：

| 风险 | 可能性 | 影响 | 缓解 |
|------|--------|------|------|
| 模型不调工具（契约变更不适应） | Medium | High | 系统提示明确工具用法；保留文本降级解析；监控降级命中率，命中率异常即回看提示词 |
| SSE plan 帧与 delta 流竞态 | Medium | Med | 帧带 updatedAt，store 时间戳单调合并 |
| 双页收敛引入回归 | High | Med | 守卫测试改写为行为级；两页等价验收 |
| 存量历史消息渲染异常 | Low | Med | 降级 chip 渲染覆盖旧 PLAN 文本，回归测试含旧格式样本 |
| 钉顶锚点遮挡内容 | Medium | Low | Phase 2 前 HTML 原型 spike 实测两种锚位 |

**待解决问题（开发前必须解决）**：
- [ ] 活跃条锚点：聊天区顶部 sticky vs 输入框上方 —— HTML 原型实测 —— Owner: Alex + lixb —— Deadline: Phase 2 启动前
- [ ] 计划持久化载体选型（会话 JSON vs sqlite） —— Owner: 建造者 —— Deadline: Phase 1 开工前

（建造者检查提出的 chip 锚点机制、跨回合生命周期两问已由 lixb 于 2026-12-15 拍板，详见 §5.2 / §5.3 与顶部决策记录）

---

## 7. 发布顺序

| 阶段 | 内容 | 通过标准（Gate） |
|------|------|------------------|
| **Phase 1 数据层** | kernel 结构化实体 + 工具契约 + 持久化 + abort 消费 + 前端单一 store 收敛 + 删造假逻辑；视觉暂保持现状（数据先变真） | 中断 100% 显示已中断；重启恢复 100%；进度真实性抽检 ≥95%；行为级测试全绿 |
| **Spike** | HTML 原型：两种锚点位置的活跃条（复用 design-demos/ 机制） | lixb 拍板锚点位置 |
| **Phase 2 形态层** | 钉顶活跃条 + 历史 chip + 卡内视觉修正 + 空态处理 | §2 指标中 Phase 2 三项达标；旧消息回归通过 |

回滚：两阶段独立发布，各自可独立回退（Phase 1 回退 = 恢复旧 plan-card.ts 路径；Phase 2 纯前端，feature-flag 不必要，直接 revert）。

---

## 8. 留给建造者决定的部分

以下由建造者自行定夺，不需回头确认：
- plan store 的实现形态（zustand / context / 自定义 hook 等）
- 持久化具体载体与读写时机
- 历史 chip 点击展开详情的交互实现（浮层 vs 内联展开）
- 测试拆分与组织方式
- CSS 实现细节（改造现有 `.plan-card` 类族 vs 新建类族）
- 工具在 kernel 侧的注册位置与参数校验方式

---

## 9. 附录

- 2026-12-15 代码调查报告（Explore 子代理）：文件清单、UI 文字化还原、数据流、11 项问题列表（见会话记录）
- 视觉方向记录：`design-demos/direction-approved.md`（2026-11-13 选定「工位仪表」）
- 现版四态检查页：`design-demos/plan-card-live.html`
