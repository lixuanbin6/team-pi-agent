# team-pi-agent 详细设计 v2（会话控制层）

> 承接 [DESIGN.md](DESIGN.md)（架构/状态机/边界守卫已定）。本文补齐会话控制层：会话内供应商/模型选择、思考级别完整档位、技能启停、以及既有实现的固化。每项含：数据流、API、UI、验证标准。

## 0. 范围与不做

| 做 | 不做 | 理由 |
|---|---|---|
| 会话级模型/供应商切换 | 每条消息换模型 | pi 会话上下文与模型绑定，逐条切换破坏 KV cache，成本陡增 |
| thinking 档位按模型能力过滤 | 固定 5 档 | glm-5.2 只支持 off/high/max，`minimal/low/medium/xhigh` 映射为 null，硬列出来是坏 UI |
| 技能启停（目录级） | 技能编辑器 | 技能内容走 pi-workflows MR，UI 只管"这次会话用不用" |
| 会话隔离按 ticket:role | 跨工单共享会话 | 已实现，本文只固化 |

## 1. 会话模型与供应商选择

### 1.1 现状与差距

- 现状：所有角色会话用 `createAgentSession` 默认模型（settings.json 的 glm-5.2）。roles.json 里 `model: "glm-5.2:high"` 的模型部分**实际没生效**（已在 v2 实现中修复）。
- 供应商页已有 `GET /providers`（auth.json + models-store.json 聚合），但对话页用不到它。

### 1.2 数据流

```
UI 模型选择器（供应商分组）
  → POST /prompt {id, role, message, model?: "zai/glm-5.2", thinking?: "high"}
  → kernel runRole(id, role, {model, thinking})
      ├─ 新会话：modelRuntime.getModel("zai","glm-5.2") → createAgentSession({model, thinkingLevel})
      └─ 已存在且 model ≠ 当前：session.setModel(该Model) + setThinkingLevel()
          （pi 在下一轮生效；进行中的流不中断）
```

关键点：
- `session.modelRuntime` 是 AgentSession 公开 getter（agent-session.d.ts:249），**kernel 已持有**，不需要自己构造 ModelRuntime。
- 模型 ID 格式用 `provider/model`（如 `zai/glm-5.2`），与 `/providers` 返回数据直接对齐，UI 无需再拼。
- 会话的当前模型经 SSE 广播：`message_start` 事件带 `model` 信息 → emit `{type:"model", key, model}`，UI 徽章实时正确。

### 1.3 API

```
GET /models                    → 按供应商分组：[{provider:"zai", models:[{id:"glm-5.2", name:"GLM-5.2", reasoning:true, levels:["off","high","max"]}]}]
POST /prompt  增加 model 参数   （见上）
```

`levels` 计算规则：读 models-store.json 的 `thinkingLevelMap`，取值非 null 的 key。glm-5.2 → `["off","high","max"]`。UI 思考下拉从固定 5 档改为按所选模型的 levels 渲染——修复"选了 medium 实际静默降档"的坑。

### 1.4 roles.json 的 model 字段语义修正

`"glm-5.2:high"` 拆开后模型部分现在真正生效：角色默认模型 = 该值；用户在 UI 选择则覆盖一次（会话内存，不写回 roles.json——角色默认值属于团队规范，个人临时选择不属于）。

### 1.5 验证

- 切换模型后 `GET /state` 无变化（模型不是状态机属性），但 SSE 出现 `{type:"model"}` 帧
- 同一会话先 glm-5.2 再 glm-5.2-highspeed，两条回复的 `message_start.model` 不同
- roles.json 里 developer 的 `:high` 默认档在无 UI 选择时生效（对比两条回复的 reasoning 长度）

## 2. 思考级别：完整档位与降级提示

### 2.1 现状与差距

- 现状：UI 硬编码 `["off","low","medium","high","max"]`；kernel 接受任意字符串直接透传。
- 坑：glm-5.2 的 `thinkingLevelMap` 中 `low/medium/xhigh` 均为 null——选了等于没选，无任何提示。

### 2.2 设计

1. **档位来源单一化**：`/models` 返回每模型的 `levels`（§1.3 规则）。UI 下拉项 = 当前所选模型的 levels ∩ `["off","low","medium","high","xhigh","max"]` 顺序排列。
2. **kernel 侧校验**：runRole 收到 thinking 后，若不在该模型 levels 内 → 400 `{error:"模型 X 不支持思考档位 Y，可选: off/high/max"}`，不静默。
3. **思考过程流已有**（SSE `thinking` 帧，308 帧实证），补一个细节：`thinking_start/end` 之间 UI 折叠盒标题显示"思考中…"，`text_delta` 开始后切换为回复流——现在两者共用一个缓冲区，思考结束后应清空 thinkBuf 再进 text 阶段，避免混流。

### 2.3 验证

- 选 `low`（glm-5.2 不支持）→ 立即 400，错误信息列出可选档
- `max` 思考回复后 thinkBuf 已清空，回复 pre 中无思考文本残留

## 3. 技能启停

### 3.1 现状与差距

- 现状：技能页只读列表（`GET /skills` 列 `_shared/skills`）。kernel 每会话 `DefaultResourceLoader({noExtensions:true})` 只挂 extension，技能实际走 `~/.pi/agent/settings.json` 的 `userSkillDirs`（之前 Wa-PiAgent 写入的两条目录），**所有技能恒加载**，roles.json 工具白名单管不到技能（技能是 prompt 资源不是工具）。

### 3.2 设计

目录级开关，作用于**新会话**（与 MCP 启停同语义：销毁旧会话、下次召唤重建）：

```
workspace.json（当前工作区）:
  "skills": {"enabled": ["java-sdd-review", "git-worktree-flow"], "disabled": ["log-routing"]}
```

kernel：
```
GET  /skills          → [{name, description, enabled}]        （合并 workspace.json 开关态）
POST /skills/toggle   → {name, enabled} 写 workspace.json + reloadSessions()
```

会话构建（runRole 内）：`DefaultResourceLoader({ additionalSkillPaths: enabled 的目录列表, noSkills:false })`——从"读全局 userSkillDirs"改为"显式注入"，kernel 完全掌控，不再依赖 `~/.pi/agent/settings.json` 的历史状态。

### 3.3 边界说明

- 技能内容不可经 UI 编辑（MR 评审制，D9 决策不变）。
- ops-agent 工作区只开 `log-routing`；hlk-be-parent 开 `java-sdd-review`/`git-worktree-flow`——工作区隔离自然形成，无需跨工作区开关。

### 3.4 验证

- 关掉 java-sdd-review → 召唤 analyst 问"你有哪些技能" → 回答不含它；重开 → 含
- `~/.pi/agent/settings.json` 的 userSkillDirs 不再影响会话（从 settings 删掉目录，kernel 会话技能仍按 workspace.json 加载）

## 4. 定时任务（固化既有 + 补两个缺口）

既有：CRUD/启停/手动跑/lastRun 落盘。缺口：

### 4.1 执行历史

lastRun 只有最后一次，失败排障没历史。

```
schedule.json: tasks[name].history: [{at, ok, reply(截断800), durationMs}]  （环形，保最近 10 条）
GET /schedule 返回全量；UI "历史"折叠改为下拉选条目
```

### 4.2 并发防重入

`*/30` 触发时若上一轮还在跑（reviewer 类任务可能 >30min），当前直接再起一轮 → 同 fakeTicket 会话 `already processing`。

```
const running = new Set<string>();
runTask: if (running.has(name)) return {skipped:true}; running.add(name); try{...} finally{running.delete(name)}
```

同时 cron 触发与手动触发共用此锁。UI 显示"运行中"状态从锁读，不再只看本地 running state。

### 4.3 验证

- 连续两次 `POST /schedule/run` 同名任务，第二次立即返回 `{skipped:true}`
- history 数组 ≤10 条，最早条目被挤出

## 5. 供应商页补完

既有：列表/密钥写回。缺口：

1. **连接测试**：按 provider 的 baseUrl + key 发一次最小 chat（`max_tokens:1`），UI 卡片上"测试"按钮 → 绿/红。不进 prompt 链路，纯直连探测——复用 tencent-docs testMcp 的交互模式。
2. **新增供应商**：现在只能改已有 name 的 key。补 `POST /providers {name, apiKey, baseUrl?}`：写 auth.json；baseUrl 非空时同步写 models-store.json 的 `{name:{models:[{id:"custom", api:"openai-completions", baseUrl, ...}]}}` 最小模型条目，让新供应商立刻出现在对话模型选择器。
3. **脱敏**：`GET /providers` 的 hasKey 之外，永远不回传 key 内容（现已如此，固化为断言测试）。

### 验证

- 新增 `deepseek` + key + baseUrl → 对话模型下拉出现 `deepseek/custom` → 发一条消息成功（或明确报 provider 错误）
- `GET /providers` 响应 JSON 全文搜索不到任何 key 片段（自动化断言）

## 6. 实施顺序（每步独立可验收）

| # | 内容 | 量 | 依赖 |
|---|---|---|---|
| 1 | §2 thinking 档位过滤 + 校验 + thinkBuf 清空 | ~60 行 | 无 |
| 2 | §1 模型选择（API + UI + roles 默认值生效） | ~120 行 | §2 的 levels |
| 3 | §3 技能启停 | ~80 行 | 无 |
| 4 | §4.2 防重入锁 | ~15 行 | 无 |
| 5 | §4.1 history | ~40 行 | 无 |
| 6 | §5 供应商测试/新增/脱敏断言 | ~90 行 | 无 |

合计 ~400 行，全部落在既有文件（kernel.ts / App.tsx / style.css），无新文件、无新依赖。每步验收标准已写在对应节，不新增框架级测试——现有 bun:test 补 3 个用例（levels 计算、key 脱敏、防重入）。

## 8. 实施状态（2026-08-26）

| 设计项 | 状态 | 验证证据 |
|---|---|---|
| 模型/供应商会话级切换 | 已实现 | UI 默认 `zai/glm-5.2`；SSE `selected`/`response` 均报告真实模型 |
| thinking 动态档位与校验 | 已实现 | glm-5.2=`off/high/max`；非法 low 返回 HTTP 400 |
| thinking 过程流 | 已实现 | GLM max 档实测 308 个 `thinking` SSE 帧；正文开始清空思考缓冲 |
| 技能启停与工作区隔离 | 已实现 | hlk 两技能启用；ops 专属 log-routing 启用、HLK 技能停用 |
| 定时任务防重入 | 已实现 | 并发第二次运行返回 `skipped:true` |
| 定时任务历史 | 已实现 | 手动运行后 history=1，最多保留 10 条 |
| 供应商连接测试/新增 | 已实现 | zai 探测返回 HTTP 429（链路成功、供应商限流）；key 永不回传测试通过 |
| 模型错误透传 | 已实现 | 429 返回 HTTP 502 + SSE error，不再返回空 reply |

## 9. 风险

- `setModel` 在流式进行中调用的行为未实测——设计上 kernel 只在 steer 分支外（非 streaming 时）调用，流中切模型返回 400 提示等本轮结束
- models-store.json 被 `pi` 命令更新（etag 缓存）时 kernel 读到旧目录——`/models` 每次实时读文件（已如此），不缓存
- 新供应商写 models-store.json 可能与 pi 自身写入竞争——只在用户点"新增"时写，写前读、写后立即读回校验，不做锁（单人操作场景）
