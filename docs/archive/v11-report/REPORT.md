# v11 独立会话域 — 总结报告（M1+M2+M3）

> 分支 `feat/v11-convs` · 2026-11-19 · 对齐 Wa-PiAgent 设计见 [DESIGN-v11-convs.md](../DESIGN-v11-convs.md)

## 0. 一句话

工单层零侵入，新增 `c-*` 独立会话域：不关联工单的多话题对话，/kernel 复用现有会话管线，UI 新增「会话」页。

## 1. 已实现的逻辑

### M1 会话域基础

| 模块 | 实现 | 文件 |
|---|---|---|
| 元数据存储 | `WF_ROOT/convs.json`（临时文件+rename 原子写）；title 为空时合并 history 自动标题（v10） | [src/core/conv-store.ts](../../src/core/conv-store.ts) |
| 5 条路由 | `GET/POST/PATCH/DELETE /convs`（删除→复用回收站目录，可恢复）；`GET /convs?id=` 单查 | [src/routes/convs.ts](../../src/routes/convs.ts) |
| c- 内核分支 | `runRole`/`/prompt` 对 `c-` 前缀跳过 `upsert`（极简工单形状）；isGlobal 门控跳过；cwd 认会话 project | [src/core/agent.ts](../../src/core/agent.ts) · [src/routes/agent.ts](../../src/routes/agent.ts) |
| **pending WAL** | busy 插话入队即落盘 `WF_ROOT/pending/<key>.jsonl` → 交付进历史时 ack 删除 → kernel 重启 `restorePendingFromWal()` 回灌。**只保排队窗口，不自动重发**（历史已有文本，重发会双回复） | [src/core/agent.ts](../../src/core/agent.ts) |
| auto-compact | **不自建**——核实 pi SDK 已内置自动压缩（`_checkCompaction`/`DEFAULT_COMPACTION_SETTINGS`），自建会双重压缩 | — |
| 前端「会话」tab | NAV 03；`ConvsPage` 复用 MessageList/Composer/Bubble/useStream/ask 卡/SSE 单例；会话级模型偏好（localStorage `pi:convpref:<key>`）；置顶/双击重命名/删除；深链 `#/convs?open=id:role` | [web/src/components/ConvsPage.tsx](../../web/src/components/ConvsPage.tsx) |

### M2 队列三段语义 + 会话治理（对齐 Wa 2026-11-18 / markAgentDirty / IDLE_REAP）

| 语义 | 行为 | 入口 |
|---|---|---|
| **停止** | 只中断当前轮；队列保留但**暂停**（`pausedDrains`），不自动续跑 | `POST /stop` |
| **立即** | 中断当前轮 → 该条**马上执行** → 其余队列保留续跑（`steerImmediate` 单入口） | `POST /queue/run {msgId}` |
| **清空** | 唯一下队入口：内存 + WAL 整文件清 | `POST /queue/clear` |
| 插话 | 入队（busy 或队列非空或已暂停时一律排队，不跳队首）；`⇥` steer 走工具间隙 | `POST /prompt` |

其他治理：
- **markAgentDirty**：`/roles/save`、`/roles/delete` 后按角色 dispose 会话（旧会话握着旧 systemPrompt/工具不重建就不生效——Wa 同款坑）
- **idle reap**：每分钟扫描，空闲 >10min（`AGENT_IDLE_REAP_MS` 可调）且非流式、无排队 → dispose；历史/队列不丢

### M3 体验

- **本轮时间线**：`/activity` 事件按 ts 排序渲染成 THINK→工具→模型→错误 有序时间线，默认收起（精简）
- **过程输出折叠**：本轮（最后一条 user 之后）多段正文只显示最后一条，其余折进「过程输出 · N 条」
- **导出 md**：对话页/会话页头部按钮，纯前端 blob 下载（系统注入不导出）

## 2. 使用方法

### UI（推荐）

1. 侧栏点「**03 会话**」→ 点「**+ 新会话**」→ 直接开新话题（角色自动：上一个角色 → 第一个 general 角色 → pi）
2. 直接输入发送——**首条消息自动变成会话标题**（列表一眼认话题）
3. 列表：单击切换会话 / 双击重命名 / ☆ 置顶 / × 删除（进回收站）
4. 「导出 md」按钮下载当前会话全文

### API

```bash
# 建会话（不调 LLM）
curl -X POST :9802/convs -d '{"role":"explorer"}'
# 对话（/prompt /history /queue /stop 全复用，id 传 c- 号）
curl -X POST :9802/prompt -d '{"id":"c-xxx","role":"explorer","message":"..."}'
# 队列三段语义
curl -X POST :9802/stop        -d '{"id":"c-xxx","role":"explorer"}'          # 暂停
curl -X POST :9802/queue/run   -d '{"id":"c-xxx","role":"explorer","msgId":"q1"}'  # 立即
curl -X POST :9802/queue/clear -d '{"id":"c-xxx","role":"explorer"}'          # 清空
```

### 通用角色（可选）

`roles.json` 加 `"general": true` 的角色（示例见 [DESIGN-v10-conv.md §3](../DESIGN-v10-conv.md)）→ 会话页角色链优先用它；不加则回退现有角色。

## 3. 自测证据（9802 隔离实例，explorer 短回合）

| # | 用例 | 结果 |
|---|---|---|
| 1 | 建会话 → 发消息 → 自动标题「只回复 ok…」进列表 | ✅ |
| 2 | **工单零侵入**：`state.json` 无 c- 工单、`/conversations` 无 c- 线 | ✅ |
| 3 | PATCH 置顶/标题 / DELETE 入回收站（trash 文件落盘） | ✅ |
| 4 | busy 插话 → WAL 文件出现 → 交付后清空（0 字节） | ✅ |
| 5 | **kill kernel 重启 → `[wal] pending 队列已回灌 1 条` → GET /queue 恢复** | ✅ |
| 6 | **三段语义**：停止 `queuePaused:true` 队列保留 → 「立即」B 先执行其余续跑 → 「清空」队列+WAL 全清 | ✅ |
| 7 | **idle reap**（阈值 15s 实测）：扫描日志 `idleMs=53145/15000` → 会话回收 | ✅ |
| 8 | markRoleDirty：`/roles/save` 后按角色 dispose（响应 ok） | ✅ |
| 9 | 全量门：tsc 0 错 / bun test 36 pass / vite build ✓ | ✅ |

实机截图：会话列表（自动标题/置顶/删除/导出按钮）与对话流已在本轮对话中贴出（浏览器面板实拍）。

## 4. 已知边界

- 窄窗口（≤900px）沿用既有响应式：会话列表隐藏（与工单对话页同规则）——桌面为主
- WAL 只保「排队窗口」：交付后进历史，不自动重发（防双回复）
- ConvsPage 角色下拉未做（会话角色建会话时定死，切换=开新会话）
- 未合 main、未动 9800——合并/部署待用户指令
