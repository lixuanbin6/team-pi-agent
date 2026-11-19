# team-pi-agent 设计文档

> 团队智能体平台：工单状态机驱动的 pi-agent 编排层 + WebUI。
> 事实源三件套：pi SDK（引擎）、pi-workflows 仓库（规范，MR 评审）、本 kernel（编排）。
> 系列文档：[DESIGN-v2.md](DESIGN-v2.md)（会话控制层）· [DESIGN-v3.md](DESIGN-v3.md)（迭代中心化/云效统一视图）· [DESIGN-v4.md](DESIGN-v4.md)（Harness 补强）· [DESIGN-v5.md](DESIGN-v5.md)（多工单并行 worktree）· [DESIGN-v5.1.md](DESIGN-v5.1.md)（顺畅度改进）· [DESIGN-v6.md](DESIGN-v6.md)（操作流畅度 N1-N7）· [DESIGN-v7.md](DESIGN-v7.md)（可观测性与自动闭环）· [DESIGN-v8-shell.md](DESIGN-v8-shell.md)（壳重构：SSE 单例/四店/Chat 拆件）· [DESIGN-v9-fanout.md](DESIGN-v9-fanout.md)（复杂任务拆分并发 fan-out）· [DESIGN-v10-conv.md](DESIGN-v10-conv.md)（通用对话：多线/自动标题/通用角色）· [DESIGN-v11-convs.md](DESIGN-v11-convs.md)（独立会话域，对齐 Wa-PiAgent）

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
┌─ WebUI（薄壳，6 页面）──────────────────────────────┐
│ 看板(工单×阶段) │ 对话 │ 定时任务 │ MCP │ 供应商 │ 技能 │
└──────────────── HTTP + SSE ────────────────────────┘
┌─ kernel（Bun + pi SDK，~1000 行）───────────────────┐
│ 状态机+门控钩子 │ 角色注册表 │ 会话管理(多时间线)   │
│ scheduler   │ MCP 透传   │ 通知(企微)               │
│ 韧性层：工单锁 │ per-provider 并发池 │ busy 透出    │
└────────────────────────────────────────────────────┘
┌─ pi SDK（不动）────────────────────────────────────┐
│ createAgentSession │ SessionManager │ auto-retry   │
└────────────────────────────────────────────────────┘
┌─ pi-workflows（git 仓库 = 纯团队规范，MR 评审）────┐
│ workflow.json │ roles.json │ prompts/ │ skills/    │
│ extensions/ │ projects/*/workspace.json            │
└────────────────────────────────────────────────────┘
  运行态（gitignore/仓库外）：state.json schedule.json
  history/ artifacts/ .env(~/.pi/workspaces/.env)
```

已验证地基（2026-08-25）：`createAgentSession` + GLM 跑通；状态机自检通过；HTTP 端到端（pin/advance/prompt）+ 真实 LLM 回复 `{"reply":"OK"}`。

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

**防重入（2026-08-27 已实现）**：`busyTickets` 工单级互斥锁——同工单并发 advance（双击/两人同时推）第二次直接拒绝"阶段执行中"，防止 execStage 双跑。锁在 finally 释放，`GET /state` 附 `busy` 列表（锁内 + 流式中的工单），看板按钮置灰 + ⟳ 标记。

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

### 7.1 会话控制层（v2 已实现，详见 [DESIGN-v2.md](DESIGN-v2.md)）

- **双轨分工**：pi 原生 SessionManager 是上下文真源（恢复即续聊）；瘦 JSON（`history/<ticket>__<role>__<seq>.json`）只做列表预览/标题——不是债，是分层
- **多时间线**：每 `工单:角色` 可开多条会话（seq 递增），UI 可切换/重命名/删除/新开
- **模型/思考档位**：`POST /prompt` 带 `model: "zai/glm-5.2"` + `thinking`（按模型 levels 过滤，非法 400）；roles.json 的 `model: "glm-5.2:high"` 默认值生效，UI 选择只做会话级覆盖
- **SSE 事件流**：model/tool/thinking/delta/error/done/retry（pi 引擎 auto-retry 透传，重试不再黑盒）；运行中可 steer 插话排队

## 8. HTTP API（kernel 全部能力）

| 路由 | 语义 |
|---|---|
| GET /state | state.json 全量 + busy 列表（看板数据源） |
| POST /pin | {id, worktree} 钉 worktree |
| POST /advance | {id, to, confirm?} 状态机推进（含门控/钩子/防重入） |
| POST /prompt | {id, message, role?, model?, thinking?} 召唤角色对话 |
| POST /stop | {id, role} 中断当前生成 |
| GET /conversations | 会话列表（跨工单，预览+标题） |
| POST /conversations/new·select·rename / DELETE /conversations | 多时间线管理 |
| GET /models | 按供应商分组 + 每模型 thinking levels |
| GET /schedule | 定时任务列表+lastRun+history |
| POST /schedule | {name, cron, role, prompt} 创建 |
| POST /schedule/:name/run | 手动触发（防重入，skipped:true） |
| GET /roles | 角色注册表（UI 徽章数据） |
| GET /providers · POST /providers | 供应商管理（auth.json/models-store.json 真源，key 永不回传） |
| GET /skills · POST /skills/toggle | 技能启停（写 workspace.json + 重建会话） |
| GET /projects/scan · POST /projects/create | 本机目录浏览器/建项目 |
| POST /mcp/reload | 改 workspace.json 后重载会话 |

SSE `/events`（已实现）：model（选中/响应双源）、tool、thinking、delta、error、done、retry（pi auto-retry 透传）。

## 9. Scheduler

```
任务 = {name, cron, role, prompt}   // 单阶段工作流 + cron 触发
执行 = runRole(role, prompt) → 产物 → 企微 webhook 通知 → 记录历史
```

- 首批任务：ticket-watch（30min，已验证云效 API 链路）、diff 巡检（每日）
- launchd plist 退役，kernel 内 cron（Bun 生态现成库，几十行）
- 与工单流水线共享 runRole() 原语，配置模型不合并（抽象蔓延防线）

## 10. WebUI（6 页面，薄壳）

1. **看板**（首页）：工单卡按 stage 分列；点卡 → 对话页。busy 工单 ⟳ 标记 + 推进按钮置灰；断点续跑入口（"停在 developing，继续"）
2. **对话**：左侧会话列表（多时间线切换/重命名/删除/新开）+ 会话流 + 工具调用折叠 + 思考过程流 + 重试提示 + 角色徽章（显示白名单/cwd，边界可见）；模型/思考档位选择（按供应商分组、levels 过滤）；运行中插话 steer 排队
3. **定时**：新建/编辑/删除/启停/立即运行（防重入）；执行历史（保最近 10 次）
4. **MCP**：extension 列表/连接测试/启停（读写 workspace.json + /mcp/reload）
5. **供应商**：新增（3 种 API 格式，/v1/models 自动发现）/密钥/连接测试/模型刷新；读写 pi 的 auth.json、models.json 真源，key 永不回传
6. **技能**：当前工作区技能列表与启停；共享技能和工作区专属技能合并显示

技术栈：**vite + react + tailwind，单 SPA 不上 Next**（6 页面无需 SSR/路由嵌套）。Bun 生态一家亲。构建产物挂 kernel `/ui` 直接 serve，零部署依赖。

跳过：多 tab 并行、插件市场、主题、语音、i18n。

## 11. 实施顺序（每步独立可用，v1 ≈ 3 天）

| 步 | 内容 | 验收 | 量 |
|---|---|---|---|
| 1 | workflow.json + advance 钩子（auto/gate/verdict） | picked 阶段召唤 developer 被 400 | ~80 行 |
| 2 | roles.json + runRole（白名单/cwd/model 强制） | reviewer 无 edit 工具 | ~100 行 |
| 3 | scheduler 收编 ticket-watch | launchd 退役，UI 外 curl 可管 | ~80 行 |
| 4 | WebUI 4 页面 | 看板可推进工单 | ~600 行 |
| 5 | MCP 面板 | tencent_docs 启停生效 | ~50 行 |

**v1 五步全部完成（2026-08-26）**。v2 增量（详见 [DESIGN-v2.md](DESIGN-v2.md)）也已落地：

| v2 增量 | 状态 |
|---|---|
| 会话历史落盘 + 多时间线 + 会话列表 | ✅ kernel 重启不丢 |
| 模型/供应商会话级切换 + thinking 动态档位 | ✅ 非法档位 400 |
| 技能启停（workspace.json 目录级，作用于新会话） | ✅ 工作区隔离 |
| SSE 事件流（tool/thinking/delta/retry）+ steer 插话 | ✅ 思考流 308 帧实证 |
| 供应商页（新增/测试/自动发现模型/key 脱敏） | ✅ |
| launchd 常驻 plist | ✅ com.team-pi-agent.kernel |
| 韧性层：工单锁 + per-provider 并发池 + busy 透出 | ✅ 2026-08-27 |

已落仓库：`~/workspace/team-pi-agent`（bun + @earendil-works/pi-coding-agent + @types/bun；22 测试 + selftest 全绿）。

### 11.1 韧性与并发（2026-08-27）

| 机制 | 设计 | 验证 |
|---|---|---|
| 工单级防重入 | advance 入口 busyTickets 互斥；同工单并发推第二次拒绝 | 并发双发实测拦截 |
| per-provider 并发池 | `withAgentSlot(provider, fn)`，每供应商上限 `AGENT_MAX_CONCURRENT`（默认 2），超限排队；zai 满载不挡其他供应商 | 池互不挤占测试 |
| 429/5xx 重试 | **不自建**——pi SDK settings.retry 默认开（maxRetries=3 指数退避，认 429/rate-limit/5xx）；kernel 只透传 auto_retry 事件到 SSE/UI | isRetryableAssistantError 实测 |
| busy 透出 | GET /state 附 busy（锁内 + 流式中的工单）；看板 ⟳ + 按钮置灰 | 流式期间实测 busy=['E2E-2'] |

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

- ~~pi SDK `createAgentSession` 的 tools 白名单语义需实测 excludeTools 优先级~~ ✅ 已实测（步骤 2，tools 白名单生效）
- GLM coding plan 并发多角色会话的限流窗口——**已建 per-provider 并发池（§11.1）默认 2 并发**，真撞 429 调 AGENT_MAX_CONCURRENT 即可；engine auto-retry 兜底
- 产物文件 schema 无版本号——第一版直接 md，痛了再加 version 字段
- ~~WebUI 鉴权：本机 localhost 起步，团队部署时加 token~~ → 已详设于 12.3
- schedule/history/state 运行态已出 git（2026-08-27），仓库=纯规范，换机部署仓库即规范
- 多人共用一个 key = 一个限流池——团队 2+ 人真用起来时按 12.3 分 token 或接受共享池
