# 统一决策 A 期增补：ask_user 无限等待的生命周期改造（C1–C4）设计

> 路线 A（用户批准）。基于探查报告（main@18c7b51，SDK 1.8.0）。这是会话核心机制改造，按本设计执行，每批 TDD+独立审查。

## 四缺陷 → 四改造对照

| 缺陷 | 改造 | 关键锚点 |
|---|---|---|
| C1 停止/销毁不清理挂起 | AbortSignal 接入 + settle 幂等 + disposeSession/watchdog/stop 三链路统一清理 | execute 第三参 signal（pi-agent-core types.d.ts:435）；disposeSession(agent.ts:209-213)；/stop(tickets.ts:398-415)；watchdog(36-48) |
| C2 看门狗 20min 判死 | watchdog 增加 waitingHuman 状态（watchWaitEnter/Exit），tick 跳过等待档 | watchdog.ts:21-48；agent.ts:474-481 订阅 |
| C3 等待占并发槽 | （最后做）池租约 suspend/resume + ALS 传播 + ask_user sequential | provider-pool.ts:40-105；agent.ts:196-206；bus.ts ALS 先例 |
| C4 48h 过期无人唤醒 | expirePendingAsks 挂 kernel 60s tick；过期落定为"提问已过期"（agent 停止汇报） | kernel.ts:300-306 tick；createAskRecord |

## 实现顺序（风险递增）

1. **批 1（C1）**：signal 接入 + 三链路清理。纯增量，不动池/看门狗状态机。
2. **批 2（C4）**：过期释放等待。纯增量（新函数 + tick 挂载 + createAskRecord 返回 deadline）。
3. **批 3（C2）**：看门狗等待态。装配层注入 enter/exit 回调（ask-gate 不 import agent.ts，防环）。
4. **批 4（C3）**：池租约。最重，独立设计评审后实施（先出池层设计小节再动码）。

## 关键设计决定

- **settle 幂等**：正常回答/取消/暂停/过期/abort 共用一次性 settle(reason→toolResult)；首个到达者生效，其余 no-op。finally 清 listener/timer/状态。
- **abort 语义**：signal 触发 → settle("会话已停止，本次提问取消"，details.cancelled=true)——不等同于用户回答；决策记录保持待答（可补答）。
- **过期语义**：过期 → settle("提问已过期（48 小时未回答），本次等待结束——可经待确认列表补答或重新发起")；agent 收到后停止汇报。不伪装为用户回答。
- **disposeSession 兜底**：补 watchStop(key) + pauseAsksOf(key, "[会话已销毁] 停止等待")；watchdog 强杀分支同样补（保留其 lastErrorOf 写入）。
- **旁路 dispose 点**（tickets.ts 删工单/归档、kernel.ts 归档）：登记待办，本批不改（它们 dispose 的会话多已结束运行）。
- **C3 前置裁决**：ask_user 定义加 `executionMode:"sequential"`（SDK 遇之整批转串行，规避同轮并行工具共享租约陷阱）；租约用 ALS 传播（bus.ts 先例）；重取槽必须复用原 FIFO 且可被 abort 摘队。
- **测试基建**：镜像 provider-pool.test（真池+latch）、watchdog.test（假 session+短预算）、watchdog.integration.test（真内核+假 LLM）、run-integration.sh 新增模式。

## 验收用例（终审前必须全绿）

1. maxConcurrent=1：A 挂 ask → B 获槽运行 → 回答 A（B 未结束）→ A 不提前续跑；B 释放后 A 续跑，最终 used=0。
2. ask 等待超过缩短后的看门狗工具档预算 → 不强杀；回答后恢复判死。
3. 真实 /stop 中断挂起 ask → 5s 兜底前完成，pendingAsks 清零，决策记录保持待答。
4. 回答时正在排队重取槽 → abort → waiter 摘除，不幽灵续跑、不重复释放。
5. 注入时钟：deadlineAt 相等仍有效、+1ms 释放；回答/过期/取消竞争只落定一次。
6. 同轮多工具、同 key 会话重建、绕池 prompt 三边界无计数负数/跨会话误清理。
