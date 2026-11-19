# team-pi-agent 设计 v10：通用对话（非工单会话）

> 触发：用户反馈「除了开发任务走工单流程，其他通用对话功能实现得不友好，该如何设计」。
> 定位（D1 延伸）：工作流仍是主干；通用对话是**无工单的会话快路径**，不另起第二套系统。

## 1. 现状痛点（代码证据）

| # | 痛点 | 证据 |
|---|---|---|
| 1 | **单线污染**：`__global__` 每角色一条 seq 链，十件不相关的事挤一根线，上下文互染，只能 /clear | `conversations/new` 空线复用 + UI 没有开新线入口 |
| 2 | **两层弹窗**：新对话 = 选分组 → 选角色，聊天走工单 UI | `Chat.tsx newConversation` 两次 `uiPick` |
| 3 | **角色错位**：通用对话只能挑流程角色（explorer/developer…），没有助手人设；`pi` 角色 cwd 钉 team-pi-agent 仓库 | `roles.json` 无 general 概念 |
| 4 | **标题不自动**：列表显示「别名#seq / 新对话」，认不出话题 | `title` 只有手动 rename |
| 5 | **面板语义错位**：通用对话的右侧栏显示阶段边界/门控文案 | `Chat.tsx` role-panel |

## 2. 方案对比

| 方案 | 内容 | 取舍 |
|---|---|---|
| **A. 多线化（本次）** | seq 机制已在——补 UI 快路径 + 自动标题 + 通用角色标记 | 零新表、零新路由，当天可用 |
| B. 独立 conversations 域 | `convs.json` 脱离 tickets，`/conv/*` API | 新存储+新路由+UI 改造；等全局话题 >50 / 要跨 workspace 再立项（D8 纪律） |
| C. 会话内 subagent | 对话里 spawn 任务 | 不做——fanout（v9）已覆盖拆分 |

**选 A**；B 的触发条件写死：全局话题数、跨 workspace 需求二者出现其一。

## 3. P0（本次落地）

1. **一键新话题**：未选工单 / 已在全局对话时，「+ 新对话」直接开新 seq 线，不弹框；角色沿用当前
2. **自动标题**：首条用户消息前 24 字落 `hf.title`（手动 rename / 斜杠命令不覆盖）——所有会话受益，列表一眼认出话题
3. **通用角色标记**：`RoleCfg.general?: boolean`；全局对话的角色下拉只显示 general 角色（没有 general 角色则全量回退）。kernel 不用改门控——不绑 WORKFLOW 阶段天然无门控

### 通用角色配置示例（roles.json，走 MR；加了立即生效需重启 kernel）

```jsonc
"assistant": {
  "displayName": "通用助手", "description": "答疑 / 写作 / 方案讨论（不关联工单）",
  "general": true,
  "tools": ["read", "grep", "find", { "name": "bash", "ask": true }],
  "cwd": "$repo", "readOnly": true, "model": "glm-5.2:high",
  "systemPrompt": "你是通用助手：答疑、写作、分析、出方案。改代码/跑脚本前先跟用户确认范围。"
},
"coder": {
  "displayName": "脚本助手", "description": "写脚本 / 查日志 / 临时工具（可写，仅限用户确认的目录）",
  "general": true,
  "tools": ["read", "write", "edit", "bash", "grep", "find"],
  "cwd": "$repo", "readOnly": false, "model": "glm-5.2:high",
  "systemPrompt": "你是脚本助手：写一次性脚本、查日志、做数据转换。动手前报计划，危险命令先问。"
}
```

## 4. P1 备选（按需立项，未排期）

- 角色面板按 general 显示人设卡（description/模型），替代阶段边界文案
- 全局对话分组置顶 + 未读徽章（未读逻辑已有，只差置顶）
- 会话导出 md（history JSON → md，二十行）
- 全局对话冷启动记忆检索改用首条消息（当前固定 query「长期约定 偏好 项目配置」）

## 5. 不做（D8 纪律）

- 不做 ChatGPT 式无限话题树 / 话题文件夹
- 不给通用对话做 artifacts / verdict / 阶段推进
- 不把全局对话放回看板（Board 已过滤 `__global__`）
- 不做 conversations.json（B 方案触发前不做）
