# team-pi-agent 设计文档

> 团队智能体平台：工单状态机驱动的 pi-agent 编排层 + WebUI。
> 事实源三件套：pi SDK（引擎）、pi-workflows 仓库（规范，MR 评审）、本 kernel（编排）。

## 1. 问题与定位

团队（2-8 人，HLK/MOP Java 后端）需要规范化的智能体开发流程。现状痛点：

| 痛点 | 事实依据 |
|---|---|
| 中断后状态丢失 | 402/429 中断三连，"为什么中断"要人排查 |
| 规范靠自觉 | AGENTS.md §八补 7 条规则是事后总结，不能强制 |
| 工具分散 | ticket_watch 一个 plist、triage 一个脚本、开发一个 launcher |
| 会话与代码错位 | 忘传 HLK_WORKDIR 就在 develop 上干活 |

**定位**：不是聊天平台，是**工单流水线**。工单是一等公民，角色是阶段的执行器，会话是工单的属性。

与 Wa-PiAgent 的根本区别：它以会话为中心（无生命周期），我们以工作流为中心（状态机门控一切）。

## 2. 核心决策（设计探讨已拍板）

| # | 决策 | 理由 |
|---|---|---|
| D1 | 工作流中心，非角色中心 | 用户真实用法是推工单（PDR→探索→设计→编码→复审），不是挑角色。规范编码进编排，越权即拒 |
| D2 | 阶段绑定角色 + 状态机门控 | 角色 = 配置记录（白名单×cwd×模型）；写角色受阶段门控，只读角色全阶段可用 |
| D3 | 产物即交接，不共享会话 | 每阶段新会话 + 前序产物作输入。抗上下文膨胀，复刻子代理 task contract 模式 |
| D4 | 人工闸门：confirmed / deployed | 写操作边界和生产动作永远人拍板（复用 pick-confirm 显式确认纪律） |
| D5 | kernel 是产品，WebUI 是壳 | 全部逻辑在 kernel HTTP API，前端只展示触发。curl/企微/UI 同权 |
| D6 | MCP 不建管理层 | pi extension 原生支持，kernel 只传路径。WebUI 只做列表/测试/启停 |
| D7 | 定时任务收编进 kernel | 替代 launchd 分散 plist，与工单共享 runRole() 原语但配置不合并 |
| D8 | 不做 DAG 引擎 | 顺序状态机够用；并行需求出现时 roles 数组 AND 一下 |
| D9 | 规范 = git 仓库 MR 评审 | workflow.json/roles.json/prompts 改动走 MR，prompt 也是代码 |

## 3. 架构

```
┌─ WebUI（薄壳，4 页面）─────────────────┐
│ 看板(工单×阶段) │ 对话 │ 定时任务 │ MCP  │
└──────────── HTTP + SSE ────────────────┘
┌─ kernel（Bun + pi SDK，~500 行核心）───┐
│ 状态机+钩子 │ 角色注册表 │ 会话管理     │
│ scheduler   │ MCP 透传   │ 通知(企微)   │
└────────────────────────────────────────┘
┌─ pi SDK（不动）────────────────────────┐
│ createAgentSession │ extensions │ tools │
└────────────────────────────────────────┘
┌─ pi-workflows（git 仓库，团队规范）────┐
│ workflow.json │ roles.json │ prompts/  │
│ skills/ │ extensions/ │ projects/*/    │
└────────────────────────────────────────┘
```

已验证地基（2026-08-25）：`createAgentSession` + GLM 跑通；状态机自检通过；HTTP 端到端（pin/advance/prompt）+ 真实 LLM 回复 `{"reply":"OK"}`。现有代码 `src/kernel.ts` ~110 行。

## 4. 状态机与工作流绑定

### 4.1 阶段图

```
picked ──→ confirmed ──→ developing ⇄ done ──→ cased ──→ deployed
 (分析)    (人工闸门)     (开发)  (审查)   (case)   (人工闸门)
                              ↑__________|
                              FAIL 弹回
```

### 4.2 workflow.json（进 pi-workflows，MR 评审）

```jsonc
{
  "picked":     { "role": "analyst",   "auto": true,  "gate": null },
  "confirmed":  { "gate": "human" },                        // 人工决策点，无角色
  "developing": { "role": "developer", "auto": false },     // 人触发，迭代式
  "done":       { "role": "reviewer",  "auto": true, "gate": "review-pass" },
  "cased":      { "role": "analyst",   "auto": true },
  "deployed":   { "gate": "human" }                         // 生产动作永远人拍板
}
```

### 4.3 advance() 语义（唯一状态变更入口）

```
POST /advance {id, to}
  1. 校验 NEXT 表合法流转
  2. gate:human → 必须带 confirm:true 才放行
  3. auto:true → 召唤阶段角色执行，产物写 state.json
  4. gate:review-pass → reviewer verdict=PASS 才落 done；FAIL 弹回 developing
```

**逃生舱**（防僵化）：
- 只读角色（explorer/ops）不受阶段门控，任何阶段可召唤
- 裸 API：琐碎任务 `POST /prompt` 直接跑，不上流程
- Bug 快车道（v2）：缺陷类允许 picked→developing 跳过分析。第一版不做

## 5. 角色 = 配置记录

5 个角色来自真实会话提炼（mop-invoice SDD 流程），非剧场角色：

```jsonc
// roles.json（进 pi-workflows）。stages 字段已废——归 workflow.json 管（D2）
{
  "analyst": {
    "displayName": "分析师",
    "tools": ["read", "grep", "find", "tencent_docs", "yunxiao_read", "codegraph"],
    "cwd": "$repo", "readOnly": true, "model": "glm-5.2:mid",
    "prompt": "_shared/prompts/analyze.md"
  },
  "explorer": {
    "displayName": "探索者",
    "tools": ["read", "grep", "find", "codegraph"],
    "cwd": "$worktree", "readOnly": true, "model": "glm-5.2:mid"
  },
  "developer": {
    "displayName": "开发者",
    "tools": ["read", "grep", "edit", "write", "bash"],
    "bashDenylist": ["git push*", "git reset --hard*"],
    "cwd": "$worktree", "readOnly": false, "model": "glm-5.2:high"
  },
  "reviewer": {
    "displayName": "审查者",
    "tools": ["read", "grep", "find", "bash"],
    "bashAllowlist": ["mvn *", "git diff *", "git log *"],
    "cwd": "$worktree", "readOnly": true, "model": "glm-5.2:high"
  },
  "ops": {
    "displayName": "运维",
    "tools": ["read", "grep", "bash"],
    "bashAllowlist": ["python3 *es_query*", "git log *"],
    "cwd": "$repo", "readOnly": true, "model": "glm-5.2:mid"
  }
}
```

cwd 变量：`$repo` = 工单所属项目 repo，`$worktree` = 工单钉的 worktree（未钉则 kernel 拒绝召唤写角色，落 /tmp 只对只读角色）。

## 6. 边界守卫（安全核心，五层）

| 层 | 机制 | 挡住什么 |
|---|---|---|
| 工具 | tools[] 白名单 | 审查者改代码、运维删库 |
| Bash | allowlist/denylist 子命令级 | git push、reset --hard、任意 shell |
| 空间 | cwd 钉 worktree | develop/main 误操作 |
| 时间 | stage 门控（写角色） | picked 阶段就动手写代码 |
| 远端/生产 | 硬编码禁 push + Jenkins human-only + ES 只读凭据 | 未评审外推、自动部署 |

执行链：kernel 读 roles.json → createAgentSession({cwd, tools, excludeTools}) → pi SDK 强制。**不是 prompt 约束，是进程级强制**——LLM 想越权也调不到工具。

## 7. 会话与产物

```jsonc
// state.json（kernel 写，git 不管）
{
  "tickets": {
    "HLKCRM-3297": {
      "stage": "developing",
      "worktree": "~/.pi/workspaces/pi-workflows/projects/hlk-be-parent/repo/../wt-3297",
      "artifacts": {                       // 产物即交接（D3）
        "picked":   { "at": "...", "ref": "artifacts/HLKCRM-3297/design.md" },
        "done":     { "at": "...", "verdict": "FAIL", "ref": "artifacts/HLKCRM-3297/review-3.md" }
      },
      "updatedAt": "..."
    }
  }
}
```

- 每阶段 = 新 AgentSession + 阶段 prompt + 前序产物文件路径（不灌全文）
- 产物落 `pi-workflows/artifacts/<ticket>/`（gitignore，本机事实）
- 断点续跑：重启 kernel 读 state.json，`/prompt` 复用内存会话或从产物重建

## 8. HTTP API（kernel 全部能力）

| 路由 | 语义 |
|---|---|
| GET /state | state.json 全量（看板数据源） |
| POST /pin | {id, worktree} 钉 worktree |
| POST /advance | {id, to, confirm?} 状态机推进（含门控/钩子） |
| POST /prompt | {id, message} 或 {id, role, message} 召唤角色对话 |
| GET /schedule | 定时任务列表+上次结果 |
| POST /schedule | {name, cron, role, prompt} 创建 |
| POST /schedule/:name/run | 手动触发 |
| GET /roles | 角色注册表（UI 徽章数据） |
| POST /mcp/reload | 改 workspace.json 后重载会话 |

SSE（v1.1）：`/events` 推 agent_start/end、review verdict、schedule 完成——v1 轮询够用。

## 9. Scheduler

```
任务 = {name, cron, role, prompt}   // 单阶段工作流 + cron 触发
执行 = runRole(role, prompt) → 产物 → 企微 webhook 通知 → 记录历史
```

- 首批任务：ticket-watch（30min，已验证云效 API 链路）、diff 巡检（每日）
- launchd plist 退役，kernel 内 cron（Bun 生态现成库，几十行）
- 与工单流水线共享 runRole() 原语，配置模型不合并（抽象蔓延防线）

## 10. WebUI（4 页面，薄壳）

1. **看板**（首页）：工单卡按 stage 分列；点卡 → 对话页。断点续跑入口（"停在 developing，继续"）
2. **对话**：会话流 + 工具调用折叠 + 角色徽章（显示白名单/cwd，边界可见）
3. **定时**：列表/开关/手动触发/历史输出（替代 tail ticket_watch.log）
4. **MCP**：extension 列表/连接测试/启停（读写 workspace.json + /mcp/reload）

技术栈：**vite + react + tailwind，单 SPA 不上 Next**（4 页面无需 SSR/路由嵌套；Next 的 284KB 复杂度是 Wa-PiAgent 的选择不是我们的）。Bun 生态一家亲。

跳过：多 tab 并行、插件市场、主题、语音、i18n。

## 11. 实施顺序（每步独立可用，v1 ≈ 3 天）

| 步 | 内容 | 验收 | 量 |
|---|---|---|---|
| 1 | workflow.json + advance 钩子（auto/gate/verdict） | picked 阶段召唤 developer 被 400 | ~80 行 |
| 2 | roles.json + runRole（白名单/cwd/model 强制） | reviewer 无 edit 工具 | ~100 行 |
| 3 | scheduler 收编 ticket-watch | launchd 退役，UI 外 curl 可管 | ~80 行 |
| 4 | WebUI 4 页面 | 看板可推进工单 | ~600 行 |
| 5 | MCP 面板 | tencent_docs 启停生效 | ~50 行 |

已落仓库：`~/workspace/team-pi-agent`（bun + @earendil-works/pi-coding-agent + @types/bun；smoke/kernel 自检全绿）。

## 12. 延后组件设计（v2，本文为占位蓝图，实施前需再评审）

> 三件套在 v1 明确跳过。这里是触发条件 + 到时候怎么做，不是现在的任务。

### 12.1 Next/SSR —— 触发前不引入

- **触发条件**（满足其一才启动）：(a) 团队 >8 人且要手机浏览器顺滑用看板；(b) 出现 SEO/分享只读页需求（如产物链接给非开发岗）。
- **届时方案**：不迁移现有 SPA。新增 `web-ssr/` 只包需要 SSR 的路由（看板只读镜像），与 SPA 共用 kernel API。React Router → Next app router 的 4 页面重写约 1 天，但收益只有首屏——届时再算这笔账。
- **现在做对的事**：SPA 保持纯静态构建（`bun build` 产物挂 kernel `/ui` 路径直接 serve），零部署依赖。这条已经让"上不上 Next"变成纯技术选型，不带迁移包袱。

### 12.2 DAG 引擎 —— 用 roles 数组顶住，直到顶不住

- **触发条件**：出现真实的并行阶段（首个例子大概率是 done 阶段 reviewer + tester 并行，verdict AND 合并）。
- **届时方案（递进，各 ~20 行）**：
  1. workflow.json 某阶段 `"roles": ["reviewer","tester"]`，kernel `Promise.all` 召唤，verdict 全 PASS 才放行——**先做这个，大概率永远够**
  2. 同阶段失败重试单角色：`Promise.allSettled` + 只重跑 FAIL 的
  3. 跨阶段依赖图（真正的 DAG）：**只有当 1+2 都用过且出现第 3 条并行链时才立项**。形态：workflow.json 里 stages 从 map 变 `{after: ["done","tested"]}`，kernel 拓扑序展开——依然无引擎、无节点类层次，就是两层 map + 一个排序函数
- **永不做的**：可视化拖拽编排器、条件分支 DSL、子图复用。状态机 6 阶段是团队流程的事实，不是可任意拓扑的通用图。

### 12.3 鉴权 —— 两级 token，不建用户系统

- **触发条件**：kernel 离开本机（部署到团队跳板机/mac mini 那天）。
- **届时方案（半天）**：
  1. `AUTH_TOKEN` env：所有 mutating 路由（advance/pin/prompt/schedule）查 `Authorization: Bearer`；GET 放行（看板只读可匿名）
  2. `ADMIN_TOKEN` env：schedule 创建/MCP reload 用更高一级 token——防止普通成员改定时任务影响所有人
  3. 挂在内网 + `Bun.serve` 前面加 20 行 middleware，完事
- **永不做的**：用户表、登录页、RBAC、session。团队 8 人，token 分发靠嘴，审计靠 state.json 的 updatedAt + 操作日志（v1.1 加一行 console 记录即可）。
- **现在的坑位**：kernel.ts 的 fetch handler 已是唯一入口，届时 middleware 插一处，不伤结构。

## 13. 风险与开放问题

- pi SDK `createAgentSession` 的 tools 白名单语义需实测 excludeTools 优先级（步骤 2 第一件事）
- GLM coding plan 并发多角色会话的限流窗口未测——developing+review 同时跑时观察
- 产物文件 schema 无版本号——第一版直接 md，痛了再加 version 字段
- WebUI 鉴权：本机 localhost 起步，团队部署时加 token（不建用户系统）→ 已详设于 12.3
