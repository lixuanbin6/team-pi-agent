# 频道对接升级计划（PLAN-CHANNEL-UPGRADE）

> 状态：**CU-1/CU-2/CU-3 已落地**（2026-12-09 六计划批次执行，合并提交 cdcfba7：CU-1 feb19a9 / CU-2 1916959 / CU-3 ef62c5f；12-10 真机修复 bcfa56e）。遗留：CU-3 #4 超长回复只截断（4000 字）未分片——见 `docs/BATCH-EXEC-2026-12-10.md` 批次 1。诊断证据见会话记录（频道对接调研）。
> 定位：多人使用机器人的前提工程；建议 CU-1 排在 PLAN-TEAM-DEPLOY 阶段 A 之前或并行。

## 1. 诊断摘要（关键证据）

- **跨人串味（最严重）**：`_chatId` 参数未使用（channel-wecom.ts:59）——同一机器人所有群/私聊共享一个会话，跨人上下文互相可见
- **企微消息不入 WAL**：忙碌时 steer→直发（channels.ts:84-90），内核重启即丢——Web 端有 WAL 兜底，企微端没有，标准不一致
- 无 msgId 排重（断线重投重复回复）；非文本消息静默丢弃（channel-wecom.ts:38）
- 无 ChannelAdapter 抽象（企微专名穿透 channels.ts/channel-wecom.ts/meta.ts/面板 4 处）；保存一条配置全体频道断线重连（connectAll）
- 频道页无状态灯/测试发送/单频道启停；secret 明文落盘且 GET 明文下发（H8）
- 被动回复时效窗：长任务完成回复可能超企微窗口失败；回复整段一次性无流式

## 2. CU-1：会话映射与可靠性对齐（P0，~1.5 天）

| # | 任务 | 验收 |
|---|---|---|
| 1 | 会话映射键 `频道:chatId:userId → 会话`（对齐 WaPi mappings 思路：群按群隔离、私聊按人隔离） | 两群/两人互不串味；`/new` 重置会话生效 |
| 2 | msgId 排重表（近期窗口） | 重放消息不产生重复回复 |
| 3 | 企微忙碌消息入通用队列 + WAL（复用 ticket-queue，删特例路径） | 重启后排队消息回灌送达（对齐 Web 端标准） |
| 4 | 非文本消息回「暂不支持该消息类型」提示 | 图片/语音不再静默 |
| 5 | H8：secret 迁 env/密文存储 + GET 脱敏（尾 4 位回显，对齐 WaPi maskSecret） | workspace.json 与 REST 均无明文 |

## 3. CU-2：ChannelAdapter 抽象与体验（P1，~2 天）

| # | 任务 | 验收 |
|---|---|---|
| 1 | `ChannelAdapter` 接口（进站归一 InboundMessage/回复/推送/图片下载可选降级），企微首个实现；配置 `wecomChannels` → `channels[]` + type 字段，REST/UI 同步 | 加新渠道只需实现 Adapter，4 处专名穿透消除 |
| 2 | 保存改按频道 delta 重连 | 改一条配置不再全体闪断 |
| 3 | 频道页：连接状态灯（四态）/测试发送按钮/单频道启停/secret 脱敏回显 | 状态一眼可读；测试发送可达 |
| 4 | 被动回复超窗兜底：长任务完成改走主动 sendMessage 通道 | 超窗场景回复仍可达 |

## 4. CU-3：体验增强（P2，~2 天）

- 回复增量流式 + 节流（对齐 WaPi 500ms throttle + 非阻塞 ack 模式）
- 斜杠指令体系：`/new` `/help` `/status`（借鉴 WaPi commands.ts）；「日志」前缀路由收编为指令
- 图片接收：downloadImage 落盘 → 附件进模型（对齐粘贴图双通道）
- 回复分片 chunkByBytes（超长回复切片）

## 5. 依赖与顺序

- CU-1 建议在 TEAM-DEPLOY 阶段 A 之前或并行（多人用机器人的前提是不串味）
- CU-2 与 GOVERNANCE G1 的扩展双拷贝收敛同批做可减少重复接线
- 全程约束：不改 pi 引擎；所有排队/重投复用 ticket-queue/WAL 既有机制
