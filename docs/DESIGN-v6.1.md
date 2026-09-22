# team-pi-agent v6.1：执行可恢复 × 闸门持久化 × 工单事件流（+ UI 可观测补齐）

> 触发：对照 LangGraph（checkpoint/interrupt/resume）与 Microsoft Agent Framework（superstep 快照 + pending request 重抛）后找差距。
> 结论：**架构不重构**（线性状态机 + 2 个人工闸门，DAG/Pregel 是过度设计）。缺的是三样：执行中断恢复、闸门持久化、事件留痕。连同 v6 遗留的 UI 可观测问题一次补齐，~200 行。

## 0. 对照结论（谁贡献了什么）

| 借鉴点 | 来源 | 落到本项目 |
|---|---|---|
| checkpoint-before-node：节点执行前先落"我正在执行" | LangGraph | `running` 标记，崩溃后启动时恢复 |
| interrupt 是状态不是请求参数：暂停可跨进程重启存活 | LangGraph | `pendingGate` 入 state.json，重启不丢 |
| resume 载荷带原因：approve/reject/edit(带备注) | LangGraph Command | confirm 接口加 `note` |
| pending request 入快照、resume 时重抛、审批留痕 | MAF | `GET /state` 返回 gates；事件流记 pass/reject |
| 状态历史 | LangGraph（全量 state history） | **不做** time travel，只要 append-only 事件数组（轻量 20 条） |

明确不做：图引擎/DAG、checkpoint 存储后端三选一（state.json 够）、工具级 interrupt（现有 tools 白名单×cwd×bash 过滤更严）、前端框架替换。

## 1. 差距 → 修复

### G1 执行中断无恢复（借 LangGraph checkpoint-before-node）
- 现状：advance 先落盘目标 stage 再跑 execStage；kernel 崩溃/重启后 busyTickets（内存）丢失 → 工单卡在 developing/done 等阶段，无产物、无弹回、无提示。
- 修：execStage 前写 `running:{from,to,startedAt}` 入 ticket；完成/弹回清除。kernel 启动 `recover()`：有 running 的工单弹回 from 阶段并记 `recover` 事件。

### G2 人工闸门是请求参数不是状态（借 MAF pending request）
- 现状：`confirm:true` 只是 POST 参数，无待办清单、无跨重启状态。
- 修：到达 human 门阶段写 `pendingGate:{stage,requestedAt}`；`GET /state` 附 `gates`；confirm 成功后清除（先清后放行，失败不清）。

### G3 审批无留痕 / G4 状态无历史（借两者的事件流）
- 修：ticket 加 `events:[{at,type,detail}]`（append-only，cap 20），advance 换阶/闸门/reject/恢复/移除全埋点；`GET /artifacts` 附 events，前端时间线渲染。

## 2. UI 补齐（P1+P2）

| # | 项 | 修法 |
|---|---|---|
| U1 | 通知系统太弱：单 error 槽、长文截断无 title、进展消息走红色错误样式、不自动消失 | toast（右下堆叠，info/warn/error 三级，info 4s 自动消失、error 常驻点击展开全文），App onError 拆 notify(level) |
| U2 | 会话删除钮 opacity:0 hover 才见（两套 CSS 打架） | 删 opacity 规则，× 常显 |
| U3 | 会话标题截断无全文途径 | title = 标题全文 +「双击重命名」 |
| U4 | 待审批不可发现（闸门状态只在看板按钮上） | 看板工单卡 `⏎ 待确认` 徽章（amber），确认后消失 |
| U5 | 工单经历不可见（只有产物快照） | 产物弹窗顶部渲染事件时间线（动态时间，<60s 相对值） |

## 3. 接口变更

| 接口 | 变更 |
|---|---|
| POST /advance | 可选 `note`（人工批准理由，入事件流） |
| GET /state | 响应加 `gates: [{id, stage, requestedAt}]` |
| GET /artifacts | 响应加 `events: [{at,type,detail}]` |

## 4. 实施与验证

kernel.ts（~100 行）→ App.tsx + style.css（~100 行）→ `bun test`（新增事件流/恢复/闸门断言）→ `bun run build:web`。
