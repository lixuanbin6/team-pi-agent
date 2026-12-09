# 上下文压缩（auto-compact）待办

> ✅ **2026-12-09 已兑现**：pi SDK 已升 1.8.0，双轨压缩已接入（引擎 compactionOverrides 对齐 80% 阈值 + kernel 发送前 shouldCompactBeforeSend 兜底，见 src/core/auto-compact.ts 与 src/core/compaction-overrides.ts，隔离管线实测证据见 docs/PLAN-SDK-UPGRADE.md）。以下为规划存档。

> 模式：触发即做（同 TODO-MEMORY-UPGRADE.md）。三项条件任一满足即实施。

**背景**：工单会话按 `ticketId:role` 长寿命复用，目前无上下文压缩管理，长工单会话迟早撞上下文墙。
**对标**：Wa-PiAgent `packages/kernel/src/auto-compact.ts`——发送前双条件触发（会话占用超模型窗口 80%，或上游 clamp 后输出预算 < 8192 tokens），配合 `context-estimate.ts` 做 token 估算。

**关键前提**：本项目 pi SDK 仍是 0.84.3，PLAN-v12 E 组已把 **SDK 0.84.3 → 1.8.x 升级**单独立项。pi 1.8 是 Wa-PiAgent auto-compact 依赖的版本线，升级后优先评估引擎自带压缩能力，**不要先造轮子**。

## 触发条件（任一满足即做）

1. SDK 升级到 1.8.x 立项实施时（顺带评估，首选引擎自带能力）；
2. 实际出现长工单会话因上下文超限导致请求被拒/输出截断的真实案例；
3. 单会话轮次稳定超过 40 轮或产物报告显示 token 占用持续 > 60% 窗口。

## 做法（触发后）

- 若 pi 1.8 引擎自带 compact：仅接开关与日志，不自研；
- 否则移植 Wa-PiAgent 双条件策略：`auto-compact.ts`（发送前检查 + 压缩）+ `context-estimate.ts`（token 估算）；
- 验收：长会话模拟用例——占用超阈值时发送前自动压缩，压缩后历史要点保留、工单产物引用不丢。
