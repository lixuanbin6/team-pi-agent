# 插件能力补全计划：让全类 pi 扩展在流水线里可用（PLAN-PLUGIN-CAPABILITY）

> 状态：**全部落地（2026-12-12，批次 6，提交待填）**——PC-1/PC-2（12-11）+ PC-3 按角色启用（连接器 roles 字段 + UI 生效角色多选，频道/定时继承）+ PC-4 精选目录（5 候选建议清单可调）。计划落地中。**PC-1 + PC-2 已完成并上线（2026-12-11，提交 3694c22，内核 15:30 重启实机验证）**；PC-3（4.9）与 PC-4（4.10）未实施；待拍板项「安装作用域」已按建议落地。排入 `docs/BATCH-EXEC-2026-12-10.md` 批次 4。
> 背景：owner 在网页端安装 pi-token-speed（终端状态栏显示 tokens/秒 的扩展）后感知「用不上」，追问「要增加插件能力需要怎么改造、收益是什么，不只是这个插件」。诊断结论：治理 G7 已把「装得上、管得住」做完，但内核跑的是**无界面会话**，扩展 API 里面向交互的那一半在流水线里是哑的——动态区目前只吃得下纯工具型插件。

## 1. 诊断摘要（2026-12-11 代码审计）

- **装配路径**：四类会话（网页工单 / ⌘K 对话 / 企微频道 / 定时任务）共用 `runRole` 装配线；动态插件以 `plugin:<name>` 登记在**安装时的当前工作区** workspace.json → 仅该项目工作区、且已授权的角色会话可见。卸载却是全工作区清理，两侧不对称。
- **可用面（无界面 SDK 模式）**：`registerTool` 工具与 `tool_call` 钩子可用，ask-gate / dbx-guard / nacos-guard 对插件工具同样生效；`ctx.ui` 是空实现（setStatus / notify / confirm 全空）；`registerCommand` 注册的命令没有执行器（用户发 `/cmd` 直接抛错）；`session_start` 等生命周期事件**不触发**（SDK 只在终端 / RPC 模式做「扩展绑定」，内核从不调用）→ 依赖它初始化的插件静默失效。
- **防线现状**：来源白名单校验、`--ignore-scripts --no-bin-links`、安装确认卡（扫工具清单与敏感面，但跳过传递依赖）、默认不授权任何角色、加载异常被收集但无人消费（失败静默）、每周查新仅 npm 通道。
- **生态**：npm 关键词 `pi-extension` 命中 7000+、`pi-package` 15000+，本周仍在密集发版。

| 插件类型 | 现在能用吗 | 代表 |
|---|---|---|
| 注册工具 | 能 | pi-web-search、pi-agent-browser-native、pi-background-tasks、pi-subagents、pi-mcp-extension |
| 拦截工具调用 | 能 | cc-safety-net、pi-permission-system、官方示例 confirm-destructive |
| 靠 session_start 初始化 | 静默失效 | 多数治理 / 上下文类（billion-context、context-mode、custom-compaction） |
| 状态栏 / 通知 / 确认框 | 哑 | pi-token-speed、ask-user-question、todo overlay |
| 斜杠命令 | 不可触发 | pi-plan-mode、pi-goal |

## 2. 目标与非目标

**目标**：四类扩展在四类会话里都有明确承载；插件装得上、失败看得见、兼不兼容提前知道；治理类钩子可按角色 / 项目启用。

**非目标**：不做进程内沙箱（做不到真隔离，高风险能力走 MCP 连接器）；不把网页端做成终端 UI 的完整替代，只承载通知 / 状态 / 确认 / 命令四件事。

## 3. 分期

### PC-1：无界面会话的扩展承载（P0，~1 天）

| # | 任务 | 验收 |
|---|---|---|
| 0 | 可行性验证（先做，半天内）：建会话后执行扩展绑定，用官方示例 `notify.ts` 验证通知能到达内核事件总线；记录所用 SDK 接口与版本 | 验证记录写进本文实施记录；不可行则 PC-1 整体重评 |
| 1 | 自实现界面通道（`core/extension-ui.ts`）：notify → 事件总线 → 网页 toast；setStatus → 会话状态行 → 对话页胶囊条 / 工单卡；confirm / select → 转成现有提问卡；生命周期事件（session_start 等）正常触发 | 装 pi-token-speed 后对话页胶囊条出现 tokens/秒；靠 session_start 初始化的示例扩展不再静默失效 |
| 2 | 斜杠命令入口：扩展注册的命令进 ⌘K 命令面板与 `/prompt` 命令桥（带参数表单）；用户直接发 `/cmd` 不再抛错，改为可执行或给出提示 | `/plan` 类命令可从网页触发 |
| 3 | 兼容回归：`verify.sh` 新增「扩展绑定路径」冒烟（官方示例 notify / custom-footer 各一例，隔离套件） | 新增一步全绿 |

**风险**：扩展绑定接口是 SDK 面向终端 / RPC 模式的非公开路径，SDK 升级必须回归（0.84 → 1.8 的教训）。

### PC-2：让它敢用（P1，~半天）

| # | 任务 | 验收 |
|---|---|---|
| 1 | 加载失败可见：`GET /plugins` 带 loadErrors，插件页标红 + 启动提示；连续失败自动 `enabled=false` | 坏插件不静默 |
| 2 | 兼容校验：安装 / 升级 / 查新时读插件 package.json 的 peerDependencies，与内核 pi SDK 版本比对；确认卡显示「兼容 / 未验证 / 不适配」 | 不适配的插件在确认卡就被拦或明示 |
| 3 | 安装作用域：安装时可选「仅当前工作区 / 全部工作区」，默认全部（与卸载对称）；已有条目可「推广到全部工作区」 | 跨区工单能看到插件 |
| 4 | 敏感插件工具默认确认：确认卡里命中敏感面的工具，授权时默认带 `{ask:true}` | 写类插件工具首次调用需确认 |

### PC-3：治理类钩子进工作流（P2，~1 天，前置 = PC-1）

- 「工作流级扩展」：按角色 / 按项目类型启用治理类钩子（上下文压缩、危险命令拦截、改完自检），配置落 workflow.json 或 workspace.json 的新节，写法与现有 risk / light 覆盖节同风格。
- 企微频道会话与定时任务会话默认继承同角色配置，不单独再配。
- 验收：给 developer 角色启用「危险命令拦截」后，工单会话与企微会话都生效；关闭后行为回到现状。

### PC-4：精选目录（P3，按需）

- 内置一份验证过的清单（名称 / 一句话 / 类别 / 兼容版本 / 推荐授权角色），插件页「精选」区一键安装 + 预填授权；做法同供应商预设——只收验证过的，宁少勿错。
- 首批候选：联网搜索、上下文压缩、危险命令拦截、tokens/秒、OpenTelemetry 追踪。

### 明确不做

- 进程内插件沙箱。

## 4. 收益（按类）

| 类型 | 对流水线的收益 | 前置 |
|---|---|---|
| 工具能力（搜索、浏览器、后台任务、子代理） | 不改内核即可加能力——过去每个都要写内置扩展再发版 | 已可用；PC-2 补兼容与作用域 |
| 治理与上下文（压缩、危险命令拦截、自检、LSP 反馈） | 每张工单更省 token、更少误操作；对企微机器人同样生效 | PC-1 + PC-3 |
| 可观测（otel / langsmith / braintrust、tokens/秒、上下文可视化） | 接入现有审计与用量体系 | PC-1 |
| 终端交互（结构化提问、待办浮层） | 转成网页端卡片；价值取决于 PC-1 | PC-1 |

PC-1 + PC-2 做完，插件可用面从「一类」扩到「全类」。

## 5. 风险

- **供应链**：插件是内核进程内代码，可读 auth.json 与环境变量；确认卡不扫传递依赖。缓解 = PC-2 #4 +「高风险走 MCP 连接器」，不追求根治。
- **SDK 漂移**：绑定路径为非公开接口 → PC-1 #3 冒烟闸门。
- **兼容**：生态按周发版，peerDependencies 范围参差 → PC-2 #2。

## 6. 待拍板

- [x] 安装作用域默认值——已按建议落地：全部工作区（与卸载对称）
- [ ] 治理类钩子是否默认对企微频道 / 定时任务会话启用（建议：继承角色配置，不单独开关）
- [ ] PC-4 首批精选清单（上述 5 个候选是否认可）

## 7. 批次与验收

| 批次 | 内容 | 验收 |
|---|---|---|
| 4-A（~1.5 天） | PC-1 + PC-2 | 三个代表插件：pi-token-speed（界面类）胶囊条出速度；custom-compaction 或 cc-safety-net（治理类）在工单会话生效；pi-web-search（工具类）授权后可调用。另：坏插件可见失败并自动停用；不适配插件确认卡明示 |
| 4-B（~1 天） | PC-3 | developer 启用危险命令拦截后，工单与企微会话均生效 |
| 按需 | PC-4 | 精选区一键装 |

## 实施记录

- **PC-3 + PC-4（2026-12-12，批次 6）**：已完成。连接器 mcp[] 条目支持 roles 过滤（空=全部角色，向后兼容；未知角色拒、旧角色过滤告警），UI 连接器弹窗「生效角色」多选；频道/定时会话按绑定角色天然继承。精选目录 5 候选（联网搜索/上下文压缩/可观测追踪/生成速度/后台任务，包名经 npm 核实），一键安装走既有确认卡 + 推荐授权预勾（StrictMode 双触发守卫）。待拍板项「治理钩子默认启用」随实现落地：继承角色配置。

- **PC-1 + PC-2（2026-12-11，提交 3694c22 + 界面构建 b64c877，内核 15:30 重启）**：已完成并上线。
  - 4.1 可行性验证：**可行**。所用接口 `AgentSession.bindExtensions({uiContext, mode:"rpc"})`（SDK d.ts 公开声明）——绑定后自动触发 session_start，ctx.ui 到达宿主实现。验证测试保留在 `src/extension-binding.integration.test.ts`。
  - 4.2 界面通道：`core/extension-ui.ts` 集中封装（注释「SDK 升级需回归」）；notify→plugin-notify 帧→网页 toast；setStatus→plugin-status 帧（按会话过滤）；confirm/select→复用 pendingAsks 提问卡；对话页新增「速度」胶囊（解析插件状态里的 tokens/秒，解析不到不渲染；SSE 实时帧，页面刷新后需等下一条消息重现）。
  - 4.3 命令入口：`GET /commands` / `POST /commands/:name`；⌘K 面板「命令」组；/prompt 斜杠分支（未知命令回人话提示，实机验证通过）。已知：新会话首次拉命令列表会触发一次开场模型回合（约 14s），复用会话 0s。
  - 4.4 冒烟：`run-integration.sh ext-bind` 套件 9 例（含官方示例 notify / custom-footer），verify.sh 已加一步。
  - 4.5 失败可见：loadErrors 按插件汇总（GET /plugins 返回）；连败 3 次自动 enabled=false；**POST /plugins/enable 可恢复**（按 scope 翻回各工作区连接器；根因未修会再停用，页面明示）。
  - 4.6 兼容校验：自写最小 semver 范围比对（^ ~ >= 1.x * ||；prerelease 等写法标「未验证」），装/升/查新三处落 manifest.compat，确认卡显示三态，不适配仍可装但明示。
  - 4.7 作用域：默认全部工作区（批量登记 tmp+rename 原子写）；`POST /plugins/promote`；已知限制：新建工作区不会自动获得插件登记。
  - 4.8 敏感工具：确认卡命中敏感面的工具授权时默认 {name, ask:true}，非敏感不变。
  - 审查必须修 3 处已修：编辑停用任务不再被静默重开；workspace.json 原子写；自动停用可恢复。另修：看门狗误报（命令/列表路径正确收尾）。
  - 闸门：verify.sh --web 全部通过（内核 700、前端 117、路由快照 115、ext-bind 冒烟 9 例）。
- **实机验证已完成（pi-token-speed 真装实测）**：安装→加载→绑定→速度帧全链路通。期间发现并修复一个安装缺陷（见下）。
  - npm 通道安装缺陷（2026-12-11 实测）：bun add 会向上找最近的 package.json 作为项目根——家目录若有 package.json，依赖会被装进 ~/node_modules 而命令成功退出（插件目录为空，扫描报「包内容与预期不符」，界面上表现为「安装没反应」）。修复：安装/升级前先在插件目录落一个最小 package.json 钉住项目根（seedPackageJson）；补回归断言。家目录被误装的 pi-token-speed 已清理（bun remove，保留用户自装的 openai）。
  - 速度胶囊实测：SSE 事件流收到插件 plugin-status 帧（「⚡ TPS: 10.0 → 187.5 tok/s」，含 ANSI 色，前端解析时剥掉）；⌘K 命令面板列出其 /tps 命令；GET /plugins 无加载错误。注意：/tps 打开的是该插件的终端设置菜单（基于 pi-tui 的多级列表），经确认卡桥接的呈现能力有限，以基础可用为准。：速度胶囊与 toast 需装一个会走这些通道的插件（如 pi-token-speed）后在对话页观察。

### PC-1 任务 0（可行性验证，2026-12-11，**结论：可行**）
- 所用接口：`AgentSession.bindExtensions(bindings: ExtensionBindings)`（d.ts 公开声明，agent-session.js ~2795 实现）；字段 `uiContext`（ExtensionUIContext）/ `mode`（"rpc"）/ `commandContextActions` / `abortHandler` / `shutdownHandler` / `onError`。绑定后 runner 内部 `setUIContext` → `emit(session_start)`，`ctx.ui` 惰性取 runner.uiContext；`ctx.mode`/`ctx.hasUI` 同步生效。
- 验证载体：`src/extension-binding.integration.test.ts`（隔离入口 `scripts/run-integration.sh ext-bind`）：① 对照：未绑定 session_start 不触发；② 绑定后 session_start 触发、notify/setStatus 到达宿主 uiContext；③ kernel 通道端到端（confirm/select 提问卡往返、plugin-notify/plugin-status 帧）。
- 任务 1 同步落地：`src/core/extension-ui.ts`（绑定集中封装，**SDK 升级需回归**，闸门 = ext-bind 冒烟）；runRole 建会话后接入；前端速度胶囊 + toast。
