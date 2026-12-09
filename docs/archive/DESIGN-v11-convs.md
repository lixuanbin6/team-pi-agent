# team-pi-agent 设计 v11：独立会话域（对齐 Wa-PiAgent）

> 触发：用户拍板「工单层不需要动，独立做对话功能，结合 Wa 的实现给最佳设计」。
> 定位：会话（conversation）成为一等公民，`c-*` 命名空间，**工单层零侵入**——state.json / Board / advance / artifacts 一概不碰。
> 对齐对象：`~/workspace/Wa-PiAgent`（v0.10.10，monorepo：kernel/frontend/desktop/shared）。

## 1. Wa 对齐矩阵：值得借鉴的 9 件、不借的 8 件

### 值得借鉴

| # | Wa 实现 | Wa 位置 | 为什么值得 | 我们的落点 | 期 |
|---|---|---|---|---|---|
| 1 | **pending WAL**：用户消息投递前先落盘，pi 消费确认才删；失败计数；进程重启/会话重建自动重投 | `kernel/src/pending-messages.ts` | 起因是他们 2026-10-08 P0 事故：空闲回收→重生窗口内消息**静默丢失**。我们的 `queues` Map 是纯内存——kernel 重启排队消息全没，同一个坑 | `WF_ROOT/pending/<key>.jsonl`，`/prompt` 入队即落盘、drain 成功才删；`disposeSession(key, dropPending)` 只在删会话时清 WAL | **M1** |
| 2 | **auto-compact 发送前压缩**：占用 >80% 窗口 **或** pi 钳制后输出预算 <8192 token 就先压缩 | `kernel/src/auto-compact.ts`（含 clampMaxTokensToContext 复刻，注释讲清了为什么旧「输入+输出越窗」判据失效） | 我们长会话只有 ctx 百分比展示，满了只会答不动/报错；压缩触发判定可以直接抄判定函数 | `/prompt` 前查 `getContextUsage()`，超阈值先走 compact（pi SDK compact；不可用则退化为「摘要 + /clear 继承决议」），SSE 发 `compact` 事件让 UI 提示 | **M1** |
| 3 | **composer-prefs 每会话记住模型/思考档**（IndexedDB） | `frontend/src/store/composer-prefs.ts` | 我们模型选择是全局 `pi:model`——A 会话选 glm-4.5，B 会话跟着变 | `localStorage` `pi:convpref:<key>` 存 `{model,thinking}`；进会话时无显式记录才落默认（不覆盖手选——Wa 的竞态纪律照抄） | **M1**（小） |
| 4 | **队列三段语义**：「停止」只中断当前轮（队列保留暂停）；「立即」= `steerImmediate` 单入口（中断当前轮、该条马上执行、其余保留）；「清空」是唯一下队入口 | CHANGELOG 2026-11-18 首条（含 kernel `steerImmediate` 单入口 + settled 不抢先 drain 的竞态） | 我们的「停止」语义模糊：排队消息去留没定义；「立即」只有 steer（不中断当前轮） | `/stop` 加 `pause` 语义；队列卡「⇥ 立即」改走单一 `steerImmediate` 入口；`drainQueue` 加 settled 守卫 | **M2** |
| 5 | **markAgentDirty**：agent 配置保存 → 标记活跃会话待重建（工具集/系统提示是 pi 启动参数，热改不生效） | `agent-manager.ts:700` | 我们 roles.json/providers 改完后老会话还握旧 prompt，用户以为没生效 | `/roles`、`/providers` 保存成功后 `dispose` 该角色全部会话（下次 prompt 重建，历史瘦 JSON 天然保留） | **M2** |
| 6 | **空闲会话回收**：阈值 5min 常量（`IDLE_REAP_THRESHOLD_MS`），且刻意 > pi cacheWarming 270s 保温窗 | `agent-manager.ts:344,3095` | 我们 `sessions` Map 只增不减，长驻内存 | 定时 reap 空闲 >10min 的会话（in-process 无子进程，阈值可放宽；**WAL 保队列**，历史在瘦 JSON/pi jsonl 不丢） | **M2** |
| 7 | **新建默认角色优先级链**：pendingAgent → 当前会话角色 → lastAgent → 向导默认 → 最近活跃 → 第一 | `frontend/src/store/ui-prefs.ts` lastAgent + NewSessionPane `pickDefaultAgent` | v10 只做了 lastRole 一级 | `pickRole()` 抽单一函数实现整条链；发送时写 lastRole | **M2** |
| 8 | **回复显示模式**：精简=只显示本轮最后一条正文 +「过程输出 N 条」细线入口；完整=THINK→工具→正文**按原始顺序**的时间线；展开不把正文顶出视口（补偿锚点用正文气泡自身） | TurnSummary + `frontend/src/components/MessageList.tsx` + CHANGELOG 11-17 的顺序契约 | 我们「本轮过程」是平铺文本 log，工具/模型混一行 | `/activity` 事件带 ts/type，渲染成有序 segments（默认精简：末条正文；展开：完整时间线）；v8 约束内纯前端改造 | **M3** |
| 9 | **导出聊天**（md/图片） | `ExportButton` / `export-chat-image` | 通用会话常见诉求 | `/history` → md 下载按钮，20 行 | **M3** |

### 明确不借（与我们约束/哲学冲突）

| Wa 的东西 | 不借理由 |
|---|---|
| 8 套视觉主题 / 自绘标题栏 / 桌宠 / 音效青蛙 | v8 明确不上多主题；暗色 amber IBM Plex Mono 单一设计基调 |
| i18n | 中文硬编码，不上 i18next（约束） |
| IndexedDB（composer-db / ui-prefs） | v8 明确不上 IndexedDB；localStorage 足够 |
| 知识库重排/镜像/embedding 全家桶 | 大工程；我们 knowledge 面板另有定位，需要时单独立项 |
| codemode（代码形态 MCP 工具调用）/ tool_search | 架构级改造，不符合「无引擎、无类层次」哲学 |
| 内置 agent-browser MCP | 大依赖（平台二进制 + daemon）；需要时再说 |
| sessions 走子进程（pi rpc 进程/保温经济学/壳核一致性） | 我们 pi SDK in-process——session-history 直读、子进程回收窗口这类问题天然不存在 |
| 会话内 subagent / 关系网 partners | 拆分并发已由 v9 fanout 覆盖（工单语义）；对话内 spawn 不做 |

## 2. 数据模型（工单层零侵入）

`WF_ROOT/convs.json`（临时文件+rename 原子写，同 state.json 纪律）：

```jsonc
{
  "c-lx2f9a": {
    "id": "c-lx2f9a",
    "title": "9800 日志排查",            // v10 自动标题复用（history.ts 已落）
    "role": "assistant",                  // roles.json 里 general:true 的角色；缺省链见 §5
    "project": "hlk-be-parent",           // 可选：cwd 用该项目 repo；缺省当前 workspace
    "pinned": true,
    "createdAt": "2026-11-19T08:00:00Z",
    "updatedAt": "2026-11-19T08:30:00Z"
  }
}
```

- **消息**：复用 HIST_DIR，键 `c-lx2f9a:assistant`，文件 `c-lx2f9a__assistant__1.json`——`history.ts`/自动标题/回收站零改动
- **会话键** `${convId}:${role}` 复用 `sessions` / `queues` / SSE；`isGlobalConv()` 增 `startsWith("c-")` 分支（阶段门控跳过、记忆走全局库）
- **不进 state.json**：`runRole`/`/prompt` 遇 `c-` 前缀跳 `upsert`，用极简 `{id, stage:"picked"}` 解析 cwd；`/conversations` 列表天然不含（它遍历 state.tickets）

## 3. API（新增 5 条，其余全复用）

| 路由 | 语义 |
|---|---|
| `GET /convs` | 列表（updatedAt 降序，含 pinned 置顶） |
| `POST /convs` | `{role?, project?}` → 建会话（不调 LLM），title 空 |
| `PATCH /convs` | `{id, title?/pinned?}` 重命名/置顶 |
| `DELETE /convs` | `{id}` → 移入 history/trash（复用回收站，可恢复） |
| `GET /convs/:id` | 单会话 + 最新线 seq |

复用不动：`/history`（id 传 convId）、`/prompt`（isGlobalConv 分支内加 c- 判断 + WAL + auto-compact 钩子）、`/queue` `/stop` `/context` `/models` `/settings`。

## 4. UI（v8 壳内，不动工单对话）

- NAV 新增「会话」tab（快捷键 2，「对话」改 3 后顺延）——复用 `Chat` 容器：`ConvPanel` 吃 `/convs` 列表（分组=单组「会话」按 pinned/时间排）、`MessageList/Composer/Bubble/useStream` 全复用（它们只依赖 ticket 形状的极简字段）
- 会话页右侧栏：显示通用角色人设（displayName/description/模型），不显示阶段边界文案（v10 general 语义延伸）
- Composer 模型偏好按会话记忆（借鉴 #3）
- 排期 M2/M3 的队列三段语义、TurnSummary 时间线、导出按钮都挂在这个 tab

## 5. 默认角色链（Wa pickDefaultAgent 对齐）

```
pendingRole（看板带角色跳转等显式意图）
→ 当前会话角色（在会话里开新话题沿用）
→ lastRole（pi:chatRole，发送时写）
→ roles.json 第一个 general:true 角色
→ "pi"
```

## 6. 分期

| 期 | 内容 | 规模 |
|---|---|---|
| **M1（P0）** | conv-store + 5 路由 + isGlobalConv 分支 + **pending WAL** + **auto-compact 触发** + 会话级模型偏好 + 「会话」tab | ~1 天 |
| **M2** | 队列三段语义（steerImmediate）+ markDirty（roles/providers 保存即重建）+ idle reap + 默认角色链 | ~半天 |
| **M3** | TurnSummary 时间线（精简/完整）+ 导出 md | ~半天 |

## 7. 不做

见 §1「不借」清单；另加：不做会话文件夹/话题树（扁平 + pinned + 搜索够用）、不做会话内 subagent（v9 fanout 覆盖）、不做全局记忆按会话隔离（通用对话共享 workspace 记忆是特性不是缺陷）。

## 8. 实施记录（M1，2026-11-19）

- 落地：conv-store + 5 路由 + c- 分支（runRole//prompt 跳 upsert，不落 state.json）+ **pending WAL**（enqueueQueued/removeQueued/restorePendingFromWal）+ 「会话」tab（ConvsPage 复用 MessageList/Composer/useStream）+ 会话级模型偏好
- **auto-compact 未自建**：核实 pi SDK 已内置自动压缩（`_checkCompaction`/`_runAutoCompaction`/`DEFAULT_COMPACTION_SETTINGS`），自建会双重压缩——Wa 那套判定函数仅在旧版 pi 上需要
- 9802 实测：建会话 → explorer 回合 → 自动标题进列表；state.json 与 /conversations 零 c- 污染；busy 插话 WAL 落盘 → 交付 ack 清空；**kill kernel 重启 → WAL 回灌 1 条进 /queue**；PATCH 置顶/标题；DELETE 入回收站
