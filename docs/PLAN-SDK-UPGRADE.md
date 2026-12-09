# pi SDK 升级计划：0.84.3 → 1.8.x

> 日期：2026-12-09；基线：main @ 9e798ec（pi-coding-agent 0.84.3）
> 依据：两路调研——本项目 API 使用面盘点 + Wa-PiAgent（1.8.0 消费者）对照 + pi 包 CHANGELOG
> 关联：兑现 TODO-CONTEXT-COMPACT（触发条件 1：SDK 升级立项）

## 0. 核心结论（调研已确证）

1. **`createAgentSession` 签名 0.84→1.8 未破坏性变更**（options/result 字段集一致），本项目 in-process 消费模式的核心入口安全。
2. 事件名基本不变；`agent_settled` 1.8 起带 `{aborted}`；`tool_execution_*` 增可选字段（向后兼容）。
3. **四大破坏面**（必须适配/验证）：
   - **SessionManager 语义**：0.87 起 SessionManager 成为上下文权威，直写 `agent.state.messages` 不再改变请求历史（本项目瘦历史回灌靠 `appendMessage`，需验证）；1.8.0 改 `SessionManager.open` 新会话默认目录规则（需确认第三参与回灌路径）。
   - **pi-schema 替换 TypeBox 校验**（1.5.0）：17 个 bootstrap 扩展用 TypeBox `Type.Object` 声明参数——Refine/BigInt 等 TypeBox 特有特性失效；`Type` 仍可从 pi-ai 导入经 compat 映射。**本项目 package.json 未显式声明 typebox（隐式传递依赖），升级后必须显式声明。**
   - **扩展事件并集扩容**（+7 类新事件）：事件穷举 switch 需补默认分支兜底。
   - **杂项**：`shouldStopAfterTurn` 已删（项目未用 ✓）；`user_bash` fail-closed；azure provider key 改名（项目用 openai-completions 形态，需确认不受影响）；遥测已删。
4. **压缩双轨范式**（照搬 Wa-PiAgent）：pi 1.8 引擎自带阈值压缩（`contextTokens > window - reserveTokens`，默认 reserve 16384）+ 溢出 compact-and-retry；发送前 `shouldCompactBeforeSend` 兜底谓词（①占用 >0.8×window ②clamp 后输出预算 <8192）。

## 1. 目标与非目标

**目标**：pi-coding-agent ^0.84.3 → ~1.8.0；全部闸门绿；真机冒烟通过；接入双轨压缩。
**非目标**：不迁 RPC 子进程架构（维持 in-process）；不引入 codemode/MCP 工具搜索/virtual-models 等新特性（最小升级面）；不改 17 个扩展的业务逻辑（只做兼容性适配）。

## 2. 分批实施

### 批次 1：依赖升级 + 编译适配
- `package.json`：`pi-coding-agent ~1.8.0`；**显式声明 `typebox` 依赖**（版本与 pi-ai compat 对齐）
- `bun install` → `bun run typecheck` 驱动修复编译错误：
  - `agent_settled` 消费处读取 `aborted`（agent.ts:789 双兜底逻辑）
  - 事件穷举 switch 补新事件默认分支（ask-gate/read-dedup/dbx-guard 的 tool_call 拦截不受影响）
  - `tools` 字符串数组新语义（支持 `*`/`+name`/`-name`）确认 `activeTools` 白名单行为不变
- **验收**：typecheck 0 错误；`bun test` 单测全绿（model-pref/wecom-file-policy 等）

### 批次 2：会话生命周期验证（最深耦合，测试先行）
- 确认 1.8 的 `SessionManager.open/create` 签名与默认目录规则，对齐 `PI_SESSION_DIR` 传参
- **写针对性测试**（隔离目录）：
  a. 瘦历史回灌：`appendMessage` 手写 assistant 消息形态在 1.8 下 `buildSessionContext().messages` 可见且请求历史生效（SessionManager 权威语义）
  b. 孤儿 toolCall 补齐：合成 toolResult 后 pi 不拒请求
  c. `session.prompt`/`steer(text, images)`/`waitForIdle`/`abort` 行为不变
- **验收**：run-integration.sh 三套集成测试全绿；新增回灌测试通过

### 批次 3：扩展兼容验证
- grep 17 个 bootstrap 扩展的 TypeBox 用法，排查 Refine/BigInt/Transform 等失效特性（预期只在参数声明，风险低）
- 写扩展加载冒烟测试：隔离目录用 `DefaultResourceLoader`（`noExtensions:true` + additionalExtensionPaths）加载全部扩展，断言 registerTool 生效、tool_call 拦截（safe_bash denylist）仍工作
- 确认 `SettingsManager.create` / `ModelRuntime.create` 四参数在 1.8 下有效（`~/.pi/agent` auth/models 文件格式未变）
- **验收**：扩展加载测试全绿；typecheck 通过

### 批次 4：双轨压缩接入（兑现 TODO-CONTEXT-COMPACT）
- 引擎侧：会话创建后经 settings 或 RPC 对齐 `compactionOverrides`——`reserveTokens = 0.2 × contextWindow`（使引擎 80% 阈值与 kernel 判定重合）；`keepRecent` 默认不动
- kernel 侧：移植 Wa-PiAgent `shouldCompactBeforeSend` 双条件谓词（①占用 >0.8×window ②clamp 后输出预算 <8192），在 `session.prompt` 发送前检查，达标则调引擎 compact（`session` API 或等待 compact 完成再发）
- 记录：`compaction_end` 事件日志 + 工单会话压缩时间戳
- **验收**：长会话模拟用例——占用超阈值时发送前自动压缩，压缩后历史要点保留、工单产物引用不丢、后续对话正常

### 批次 5：全量回归 + 真机冒烟
- 全量 `verify.sh --web`；三套集成测试
- `src/smoke.ts` 真机冒烟（createAgentSession 全链路）
- 建测试工单跑一轮真实对话：流式输出、工具调用、ask-gate 闸门、SSE 事件流、产物落盘、usage 统计
- **验收**：全绿 + 冒烟记录

## 3. 风险与回滚

- 全程在分支 `feat/pi-sdk-1.8-upgrade_lixb` 进行，`bun.lock` 大变为预期
- 回滚：main 未合并前 `git checkout main` 即可；合并后回滚需 revert merge + 锁回 0.84.3
- 最大不确定点：批次 2 的瘦历史回灌（手写消息形态 jsonl schema 是否兼容）——若断裂，备选方案：改用 1.8 官方历史导入 API（若有）或降级为只回灌文本摘要
- 模型供应商行为：pi-ai 0.84→1.8 的 provider 重试/图片占位行为有注释级依赖（src/models.ts:33），冒烟时验证 GLM/deepseek 调用正常

## 4. 完成定义

全部批次验收通过 → 合并 main → 推送 → TODO-CONTEXT-COMPACT.md 标记已完成（触发条件 1 兑现）→ INDEX 更新。
