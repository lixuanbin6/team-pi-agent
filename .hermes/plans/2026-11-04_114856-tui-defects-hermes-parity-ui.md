# team-pi-agent 改进计划（缺陷修复 + 工作流对标 Hermes + UI 交互）

> **For Hermes:** 按批次执行，每批 = 改动 → 验证 → commit。验证循环统一 `bunx tsc --noEmit && bun run build:web && bun test`（30 pass 基线）。

**Goal:** 修掉已确认的 kernel 缺陷，补齐对标 Hermes 的三个工作流缺口（记忆每轮注入/模型 fallback 链/技能角色过滤），并把 UI 交互从「能用」提到「不用猜」。

**总原则（用户既定）：** 修任何问题时必须同步补 UI 反馈——执行中提示、状态可见、可中断、失败可见；别让用户对着无响应的界面猜。UI 基准 = ZCode/Hermes Studio：中性深色扁平、禁原生 confirm/prompt（已有 uiConfirm/uiPrompt）、长列表要搜索。

---

## 批次 A：kernel 缺陷修复（P0，先做——UI 批次依赖干净的路由表）

### A1. routes 表去重
- **文件:** `src/kernel.ts:1573-1614`
- 删除第二份 `GET /yunxiao/state`、`POST /yunxiao/discard`、`POST /yunxiao/confirm`、`POST /ask`、`DELETE /tickets`（对象字面量重复键，后值静默覆盖前值，现两份相同纯属走运）。
- 顺手：`/clear` 处理块在 `/prompt` 路由里复制两遍（1684-1704 / 1725-1744），抽 `handleClear(key)`。
- **测试:** 新增 `src/kernel-exports.test.ts` 用例——import routes 对象源码做重复键静态断言（正则扫 `kernel.ts` 内 `"GET|POST|DELETE /...":` 出现次数）。

### A2. 终态兜底帧补到 wecom/scheduler 路径
- **文件:** `src/kernel.ts:1531-1547`（scheduler）、`2022-2049`（wecom channel）
- 现状：WebUI `/prompt` 已有 error/done 兜底帧（commit b660003b），wecom/scheduler 的 `session.prompt().catch(只写 lastErrorOf)` 没有——失败时 UI busy 永挂。
- 做法：抽 `runPromptSafe(key, session, text)`（prompt + catch 写 lastErrorOf + emit error/done 兜底帧），三个调用点全走它。
- **验证:** 隔离实例起 kernel，模拟 prompt 失败（改错模型 id），断言 SSE 收到 error 帧。

### A3. reloadSessions 走 disposeSession（先 abort 再 dispose）
- **文件:** `src/kernel.ts:830-835`
- 现状：直接 `s.dispose()`，在跑会话变僵尸（SSE 照发、槽位不还）——`disposeSession()`（419-423）早修过这个，reload 没用上。
- 改法一行：`for (const k of [...sessions.keys()]) disposeSession(k)`。

### A4. state.json 原子写
- **文件:** `src/kernel.ts` saveState 定义处
- 写临时文件 + `renameSync` 原子替换；loadState 已有容错则保留，无则加 try-catch 回退。
- **验证:** `bun test`（现有 concurrency.test.ts 应仍绿）。

### A5. 全局异常兜底
- **文件:** `src/kernel.ts` main 入口
- `process.on("uncaughtException"|"unhandledRejection")`：记日志（/tmp/team-pi-agent.log 同一去向）+ emit 全局 error SSE，不退出。

### A6. bootstrap 同步脚本
- **文件:** 新建 `scripts/sync-bootstrap.sh`
- diff `pi-workflows-bootstrap/{roles.json,workflow.json,extensions/}` vs 运行时 `~/.pi/workspaces/pi-workflows/` 同名文件，不一致即红字列出 + `--fix` 时 cp。
- 顺手把当前未提交的 `prd-fetch.ts` 改动 commit（已确认与运行时一致）。

---

## 批次 B：工作流对标 Hermes（三个真缺口）

### B1. 记忆每轮注入（最值得）
- **文件:** `src/kernel.ts` `/prompt` 路径（runRole 内 606 行 memSearch 只在 `!hadContext` 冷启动分支跑一次）
- 现状：长会话中「记住：分表键用 merchant_id」经 shouldRemember 写进 mem0，但本会话永远看不到，只有下一条线生效——写读不对称。
- 改法（~15 行）：每条 user 消息发送前 `memSearch(mc, message, 4)`，命中拼 `<memory-context>` 前缀随消息注入；冷启动全量注入保留；mem0 不可达 `.catch(()=>[])` 静默（与现状一致）。
- **UI 同步（用户红线）：** 会话面板顶部已有记忆菜单，消息气泡渲染已 `stripMemoryBlock`——无需新 UI，验证注入不破渲染即可。

### B2. 角色模型 fallback 链
- **文件:** `src/kernel.ts` runRole（~440-452）、`pi-workflows-bootstrap/roles.json` + 运行时 roles.json
- 现状：单串 `"model": "glm-5.2:high"`，模型不存在直接 throw；DeepSeek 402 已炸过子 agent 一次。
- 改法（~10 行）：`model` 支持 `"glm-5.2:high,glm-5.3-flash:high"` 逗号链，逐段试 `getModel` 取第一个存在者；单串完全兼容。触发 fallback 时 emit 一条 system 提示（UI 看得见模型换了）。

### B3. 技能角色过滤
- **文件:** `src/kernel.ts` runRole（`enabledSkills`，479 行附近）、roles.json 加可选 `skills: ["yunxiao-defect-pull"]`
- 现状：技能按 workspace 全量塞所有角色（logbot 也见 yunxiao-defect-pull），占上下文且诱导越界。
- 改法（~5 行）：有 `skills` 字段则过滤，无则全量（兼容）。bootstrap 三件同步。
- **UI 同步：** roles-panel.tsx 技能多选芯片（TOOL_PRESETS 旁），没有就手编 JSON 兜底，先不做 UI。

---

## 批次 C：UI 交互（本轮重点——对照 Hermes/ZCode 基准逐条过）

> 现状盘点（已核实）：uiConfirm/uiPrompt/uiPick 已全替换原生弹窗 ✅；busy⟳/排队条/重试/上下文用量条/turn 计时 ✅；会话搜索框 ✅；toast ✅。以下为真实缺口。

### C1. 【高】生成中无「停止」按钮 —— 最大交互缺陷
- **位置:** `web/src/App.tsx` live-block（busy 时只显示 typing/liveText/计时）
- 问题：模型跑偏（尤其 developer 长任务）只能干等或重启 kernel；Hermes/ZCode 都有 stop。
- 做法：live-block 加 ⏹ 按钮 → 新端点 `POST /stop {key}`（kernel：`disposeSession(key)` 已存在，复用）→ done 帧已会清 busy。排队中的消息也从这里撤（queue-row 已有 × 移除，无则补）。
- **验证:** 隔离实例发长 prompt，点停止，断言 SSE done 帧 + busy 清 + 会话可再发。

### C2. 【高】ask 卡不带上下文 —— 用户不知道在确认什么
- **位置:** `web/src/App.tsx` ask 卡（705 行 setAsk 只收 question/options）
- 问题：ask_user 工具常带 `args`（如「放行工具调用 yunxiao_create？」只有工具名，看不到参数——放行的是哪条工单草稿？）；且 90s 超时倒计时不可见，超时后卡默默消失。
- 做法：kernel emit ask 事件补 `detail`（工具 args JSON 截断 200 字）；UI 卡显示 detail + 倒计时进度条；超时前一瞬变灰提示「已超时，已按拒绝处理」。
- **验证:** 触发工具级 ask（roles.json 给某工具 ask:true），断言卡上可见参数与倒计时。

### C3. 【高】16 处 `catch(() => {})` 静默吞错 —— 操作失败无感知
- **位置:** `web/src/App.tsx` 全散（steer ⚡、queue move ↑、/context、/history 等 16 处）
- 问题：网络断/kernel 重启时点 ⚡/↑ 毫无反应（用户红线直接命中）。
- 做法：抽 `apiSafe(url, body, {toast:true})` 包装——失败 `onError(e.message)`，成功不打扰。逐处替换，删净裸 catch。
- **验证:** 停 kernel，点 ⚡，断言 toast 报错而非沉默。

### C4. 【中】失败也自动滚底 —— error 帧到了但用户在回看
- **位置:** `web/src/App.tsx` messages 滚动逻辑（onScroll 记 atBottom）
- 做法：error/done 帧到达时仅当 atBottom 才滚；加「↓ 回到底部」浮标（atBottom=false 时出现）。
- **验证:** 生成中上滚，断言不拽底 + 浮标出现。

### C5. 【中】工单右键 = 唯一入口的隐藏操作
- **位置:** `web/src/App.tsx:363` onContextMenu（设 worktree/关联工单藏在右键）
- 问题：右键在 WebUI 无任何可见暗示；Electron 里还可能被系统菜单盖。
- 做法：工单卡 ⌗ 按钮旁加「…」溢出菜单（uiPick 复用），右键保留。纯 UI，无 kernel 改动。

### C6. 【中】阶段推进失败只有 toast —— 状态机拒绝语义丢失
- **位置:** `web/src/App.tsx` advance()
- 问题：非法流转/执行中 409 报成普通红 toast，用户不知道下一步该干嘛。
- 做法：409/非法流转的 toast 升级为带「查看状态」行动按钮的卡片（点开 showArtifacts/跳对话）；至少文案改成人话：「执行中，等 ⟳ 消失再推」。

### C7. 【低】产物 1500 字截断无「展开全文」
- **位置:** `web/src/App.tsx` stage-art `<pre>{reply.slice(0,1500)}</pre>`
- 做法：超长加「展开全文」按钮，点开渲染全文（artifact.ref 有盘上路径，`GET /artifacts` 已有）。列表页保持截断。

### C8. 【低】SSE 断线无横幅
- **位置:** `web/src/App.tsx:706` es.onerror 3s 重连
- 问题：kernel 重启的 30-60s 里界面完全没提示，像死了。
- 做法：重连期间顶部挂「连接中断，重连中…」细横幅（琥珀），恢复自动消。一行 state 的事。

---

## 批次 D：收尾验证（每批做完都跑，最后整体再跑一遍）

1. `bunx tsc --noEmit`（零错）
2. `bun run build:web`
3. `bun test`（基线 30 pass，A1 加重复键断言后 31+）
4. 隔离 E2E：`TEAM_PI_PORT=19800 PI_WORKFLOWS_ROOT=/tmp/team-pi-agent-e2e bun src/kernel.ts`
   - 建项目→建工单→pin→发消息→点 C1 停止→断言可再发
   - ask 卡带参数 + 倒计时（C2）
   - 停 kernel 点 ⚡ → toast 报错（C3）
   - curl 冒烟：`/state` `/yunxiao/state` `/roles` `/ui/`
5. 9800 重启 + 冒烟（bootout → bootstrap → curl 四连）

## 风险与边界

- **A1 删路由**：两份 handler 现在相同，删除无行为变化；但删前必须 diff 确认无分叉（已人工核过，执行时再 diff 一次）。
- **B1 每轮 memSearch**：mem0 是 qdrant 向量检索，每条消息一次的开销 ~50ms 级，可接受；`.catch(()=>[])` 保证 mem0 挂了不阻塞发送。
- **B2 fallback 链**：只影响模型不存在的场景，现网单串行为不变。
- **C1 停止**：`disposeSession` 会 abort in-flight；被停的会话下次发消息自动重建（runRole 逻辑现成），无状态残留。
- **不动**：auto-compaction（pi 原生已开）、auto-retry（SSE 已透传）、100轮 /clear 纪律（与 compaction 互补）、移动端（4 条 @media 已够桌面用，YAGNI）。

## 顺序建议

A（半天）→ B（半天）→ C1-C3（一天，UI 红线项优先）→ C4-C8（半天）→ D。也可以 A+B 一轮做完、C 单独一轮——C 全是 UI 面的活，和 kernel 改动分开验证更稳。
