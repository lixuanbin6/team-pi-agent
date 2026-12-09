# team-pi-agent v7：可观测性与自动闭环

> 触发：Wa-PiAgent 最新版（v0.10.10）对照后确认架构仍优于对方，短板集中在「done 之后看不见过程」和「FAIL / 云效 / 迭代收口要人追」。
> 原则不变：kernel 是产品，WebUI 是壳；不重构消息渲染；人工闸门不自动化；最小 diff 复用既有原语（SSE / artifact / advance / yunxiao-write / WECOM_WEBHOOK）。

## 0. 现状盘点（v6 N1–N7 已落地，别重做）

| v6 项 | 现状 | 位置 |
|---|---|---|
| N1 切工单跟随 | ✅ selected 变化 Chat 自动 openConv | `web/src/App.tsx` + `Chat.tsx` |
| N2 完成提示 | ✅ new-dot / busy-dot | `Chat.tsx` conv-row |
| N3 路径可见 | ✅ artifact.ref | `Board.tsx` artifacts-row |
| N4 全阶段产物卡 | ✅ stage-arts | `Chat.tsx` |
| N5 改动清单 | ⚠️ 有但糊：`git status` 文本塞 reply 尾部，截断 1500 字符 | `src/core/agent.ts` execStage |
| N6 企微通知 | ✅ WECOM_WEBHOOK | `agent.ts` advance + `channels.ts` runTask |
| N7 跨项目查看 | ❌ 看板仍 `t.project === project`，无「全部项目」 | `Board.tsx` visible |
| F6 云效同步 | ❌ 未做 | — |

真正缺口 = **过程不可回放** + **FAIL/云效/迭代要人追**。不靠消息块组件化解决。

## 1. O 线 · 可观测性（kernel 先行，UI 只读）

### O1 事件台账（地基）

SSE 即发即忘，done 后工具链消失。落一份结构性事件日志：

- 新 `src/core/events.ts`：`emit()` 旁路写 JSONL `~/.pi/workspaces/events/YYYY-MM-DD.jsonl`，按天滚动，保留 7 天，启动清过期
- **只落结构事件**，不落 delta/thinking（量太大）：`model` / `tool` / `plan` / `error` / `done` / `queue` / `retry` / `ask`
- 每行：`{ ts, key, type, ...摘要 }`（tool 存 name+args 前 200 字符；error 存 message）
- 路由 `GET /events?ticket=&role=&since=&limit=200`（默认倒序）

UI（薄）：
- 对话页 done 后 12s plan-card 卸载时，从 `/events?since=turnStart` 拉「本轮过程」填进 think-box（复用现有样式，不做 ToolCallCard）
- 看板展开行加最近 5 条事件（一行一条 `14:32 tool edit CustomerCard.xml`）

量：events.ts ~80 行 + 路由 ~15 + UI ~40。

### O2 结构化改动清单（N5 还债）

`execStage` 收尾改跑：

```
git status --porcelain
git diff --numstat
```

解析成 `changes: { path, st, add?, del? }[]` 挂 `artifact.changes`（reply 不再塞文本）。上限 200 文件，超出记 `changesTruncated: true`。

新路由 `GET /worktree/diff?id=&path=`：单文件 `git diff -- <path>`（reviewer bashAllowlist 已放 `git diff*`，kernel 侧再白名单一次只读命令）。

UI：产物卡 changes 渲染文件行（`M web/src/... +12 −3`），点行拉 diff 进 `<pre>`。不做 react-diff-viewer。

### O3 单轮成本

`message_end` 已带 usage。`lastReplyOf` 旁挂 `lastUsageOf: Map<key, {model, inTok, outTok, ms}>`，写进 artifact `{ run: {...} }`。看板展开行与对话 meta 显示 `glm-5.2 · 12.3k→2.1k · 48s`。不建跨工单账本（单人工具没必要）。

### O4 全局并发仪表

`GET /agents` 返回 `{ slots: {used, max}, waiters: n, busy: [id...] }`（数据源 `withAgentSlot` / `busyTickets` 已有）。看板头部一行 `Agents 3/4 · 排队 2`，复用 side-foot live 点语言。超载时琥珀色。

### O5 云效偏差（F6 的观测面）

本地 stage → 期望云效状态的映射表放 `workflow.json` 每阶段 `yunxiaoStatus?`。看板已有的云效回读列比对，不一致画黄点 + title `本地 done / 云效 开发中`。先看见，同步交给 F6。

### O6 N7 补完

看板迭代筛选旁加项目下拉：当前项目 / 全部项目（非当前项目灰显）。`visible` 过滤放行 `project === "all"`。

## 2. F 线 · 自动闭环（人在环上，不静默写）

### F6 云效状态同步（v6 遗留；实施采用既有单字段直写，不走 draft 闸门）

**不做静默批量写，也不为状态流转再弹一次闸门**。云效 create/update 内容仍走既有写闸门；状态流转是单字段低风险操作，复用 UI 下拉已在用的 `POST /meta/yxsync` 同款直写：

| 本地流转 | 云效状态 |
|---|---|
| → confirmed | 进行中（identifier `100010`） |
| → done 且 PASS | 已完成（identifier `100014`） |
| → deployed | 已完成（幂等再写一次） |
| FAIL / 回退 | 不动云效 |

实现：`agent.ts` `advance()` 末尾 `YX_FLOW[to]` 命中且工单号形如 `HLKCRM-*` 时调 `syncYunxiaoStatus(id, statusName)`（REST `PUT workitems/:id {status}`），SSE 发 `yunxiao-sync`；成功回写本地 `yxStatus` 镜像。映射表暂硬编码在 `YX_STATUS_MAP`（探索者空间 Task 类型实测；Req 类可能不同，失败静默）。

失败只 emit 事件不回滚本地 stage（云效是下游，不是真源）。与本文初稿的「draft → 人确认一次」相比，实施取了更轻的路径：每 confirmed 都弹闸门太烦，且仓库已有这条单字段直写通道。

### F7 一键回修（不是无监督循环）

reviewer / tester FAIL 后 stage 不前移（已有）。补：

- 工单卡 FAIL 徽章旁出现 `⟳ 回修`（`fixAttempts < 2` 时）
- 点击 = `advance(id, "developing")` + 自动发一条 prompt：`上一轮 ${stage} FAIL，失败点摘要：${verdict 证据前 500 字}。请修复后重新走 done。`
- `fixAttempts` 存 ticket，成功过 done（无论 PASS/FAIL）不清零，**deployed 时清零**
- 超 2 次按钮消失，停给人

不自动重跑 developer（developing 本来 `auto:false`，云效建任务要人确认）。这是 D4 的闭环形态：**机器准备弹药，人扣扳机**。

### F8 迭代复盘自动触发（TODO-v6.2 #8，照抄）

`advance` 到 deployed 成功后查 `sprintDone(s)`（同 sprint 全 deployed）→ 首次满足写一次性 SchedTask `retro:<sprint>`（role: analyst + 复盘 prompt 带迭代名）并 runTask。`state.retros:{sprint:at}` 防重跑。归档不搬移。

### F9 知识回写（克制）

deployed 且 PASS 后，analyst 短任务从本单 artifacts 提取「新增约定 / 踩坑」，走既有 `shouldRemember` 门禁写 mem0（user_id=项目）。**不自动改 `_index.md`**（人审）。失败静默。

## 3. 实施顺序（依赖排，不是重要性排）

| # | 项 | 依赖 | 量 |
|---|---|---|---|
| 1 | O1 事件台账 | 无 | ~135 行 |
| 2 | O2 结构化 changes + diff 路由 | 无 | ~110 行 |
| 3 | O6 N7 全部项目 | 无 | ~10 行 |
| 4 | F6 云效同步 | O5 映射表 | ~60 行（复用 yunxiao-write） |
| 5 | F7 一键回修 | O2（失败证据） | ~40 行 |
| 6 | O3 成本 + O4 并发仪表 | 无 | ~50 行 |
| 7 | F8 复盘 + F9 知识回写 | deployed 已通 | ~50 行 |

一个方向一个 commit；O1+O2 可先行（不动状态机）。

## 4. 明确不做

- 消息块组件化 / Wa-PiAgent 式 ToolCallCard 体系——O1 的「本轮过程」折叠够用
- react-diff-viewer / mermaid / 导出聊天图
- 静默写云效、自动部署、无监督 FAIL 重试循环
- 跨工单 token 账本、多用户实时协作
- 重构 WebUI 框架

## 5. 与 Wa-PiAgent 的对照（做完这轮）

| 维度 | Wa-PiAgent | pi-agent v7 后 |
|---|---|---|
| 工具过程 | 组件卡常驻 | 事件台账 + 本轮过程折叠（无组件化） |
| 文件改动 | diff 视图 | 结构化 changes + 按文件拉 diff pre |
| 通知 | 无 | 企微 webhook（已有） |
| 操作自动化 | 全手动 | 状态机自动阶段 + F6/F7/F8 人在环闭环 |
| 生命周期 | 无 | 状态机门控（保持优势） |

结论：不追 GUI 框架差距，把「看得见过程、FAIL 能回修、云效不脱节、迭代自己收口」补齐，架构优势才兑现。
