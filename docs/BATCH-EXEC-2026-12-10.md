# 六计划剩余项 · 分批执行清单（BATCH-EXEC）

> 状态：**批次 0–3 及批次 4 已全部完成（4.1–4.10；4.9/4.10 于 2026-12-12 批次 6 补齐）（2026-12-11）；内核已于 15:30 重启，实机验证通过；任务 4.9（治理类钩子进工作流）与 4.10（精选目录）待做；批次 5 部署上线与 2.6 字体自托管等 owner 拍板**。本文 = 六份现行计划逐条落地核对后的「剩余项总账」，对应 owner 指令「都做按批次执行」。
> 每批闸门全绿后独立提交，并在文末「实施记录」登记；完成的条目把 `[ ]` 改 `[x]`。

## 规格摘要

**原始需求**：owner 2026-12-10：「继续探讨」四个话题（智能体治理 / 频道对接升级 / 模块健壮性修复 / 界面设计对齐）→「都做按批次执行」。

**事实基线**（2026-12-10 14:30–15:00 以代码逐条核对，不以文档状态行为准）：
- 六计划主批次已于 12-09 18:43–23:25 执行并合并 main（`cdcfba7`）：治理 G1–G7、模块修复 F1/F2、频道 CU-1~3、前后端工作流 P1–P3、界面对齐 U1–U3、团队部署 A1–A4。各计划文档状态行此前仍写「未实施」，本次已更正。
- **发现并修复一处回归**：12-09 批次改的是**仓库** bootstrap，从未发布到**运行时**（内核实际读取 `~/.pi/workspaces/pi-workflows/`）；12-10 14:08 在运行时改 logbot 后执行 `sync-bootstrap.sh --fix`（运行时 → 仓库），把过期的运行时副本覆盖回仓库，丢失 fe-developer 角色卡、全角色 description、analyst 契约段、workflow frontend 两节（提交 `8a289f3` + 一处未提交改动）。与 2026-11-23 丢角色事故同类，第二次。

**技术栈**：Bun + TypeScript 内核（`src/`）；React + Vite Web（`web/src/`）；bootstrap 配置（`pi-workflows-bootstrap/` → 运行时）；测试 `bun test`（内核）+ `vitest`（`web/`）。

**每批闸门**：`bun run typecheck` + `bun test` + `bun run test:web` + `bun run build:web` 全绿；动内核的批次另跑 `bash scripts/verify.sh`。

**约束**：不改 pi 引擎；行为默认向后兼容；动运行时配置先快照（`~/.pi/backups/pi-workflows/`）再发布；内核重启由 owner 执行（`workflow.json` 仅启动时加载）。

## 落地核对结论（摘要）

| 计划 | 已落地 | 部分落地 → 去向 | 未落地 → 去向 |
|---|---|---|---|
| 治理 G0–G7 | G1 幽灵工具/dbx 防线/卫生、G2、G3、G4 框架文字+日期+续会话与 compact 重注入、G5、G6、G7 | G4 按角色裁剪（developer 工单级过滤未做）→ 批次 1；nacos_call 仅描述层软约束 → 批次 1；G4 supersede → 观察项 | G1-B reviewer/ops bash allowlist → 观察项（采样后定名单） |
| 插件能力（G7 后续） | 安装三通道 / 供应链闸门 / 授权绑定 / 查新已落地 | 无界面会话下界面通道、斜杠命令、生命周期事件缺失；加载失败静默、无兼容校验 → 批次 4（`PLAN-PLUGIN-CAPABILITY.md`） |
| 频道 CU-1~3 | CU-1 全部 5 条、CU-2 全部 4 条、CU-3 #1–#3 | CU-3 #4 回复分片（现只截断 4000 字）→ 批次 1 | — |
| 模块修复 F1/F2 | F1 4 条、F2 6 条 | — | F3 增强批 → 批次 2 |
| 界面对齐 U1–U3 | token 体系/暗色主题/组件语言/设置中心/⌘K/聚合卡 | 缓存率胶囊数据源、fill-muted 建名 → 批次 1 | MiSans 字体本地化 → 批次 2 |
| 前后端工作流 P1–P3 | 角色层、reviewer 参数化、聚合卡、智能拆票、契约注入/解析/打标、部署就绪 | 契约一致性（现为软附录）、fanout 结构化字段 → 批次 3 | 存量票补 related 迁移 → 批次 3 |
| 团队部署 A1–A4 | A1/A3/A5 全量、A2 身份渗透、A4 认领 | A2 云效写操作记 operator → 批次 1；A4 会话级 workspace 隔离 → 批次 5 | B1 服务化+日志轮转、B2 迁移备份、B3 网络开启+团队验收 → 批次 5（先拍板） |

## 开发任务

### 批次 0：回归修复与防呆（2026-12-10）

- [x] **任务 0.1 找回被覆盖的角色卡与阶段指令**
  - 描述：`pi-workflows-bootstrap/roles.json` 恢复为 12-09 合并版（13 角色 + 全量 description + fe-developer + analyst 契约段），仅保留 12-10 logbot 的新 systemPrompt；`workflow.json` 恢复 `developing.frontend` / `done.frontend` 两节；发布到运行时（先快照）。
  - 验收：角色数 13、带 description 13、workflow 引用的角色全部存在；`bun test` 0 fail 0 error（修复前有 1 个加载期 error：`developing.frontend.prompt` 取值 undefined）；`bash scripts/sync-bootstrap.sh` 输出一致。
  - 文件：`pi-workflows-bootstrap/roles.json`、`pi-workflows-bootstrap/workflow.json`；运行时 `~/.pi/workspaces/pi-workflows/{roles,workflow}.json`
- [x] **任务 0.2 bootstrap 自洽性防呆测试**
  - 描述：新增 `src/bootstrap-consistency.test.ts`——workflow.json 引用的角色必须都有角色卡；每个角色卡必须有非空 systemPrompt / description / tools；覆盖节不得为空节。
  - 验收：故意删掉 fe-developer 时测试变红；恢复后变绿。
  - 文件：`src/bootstrap-consistency.test.ts`
- [x] **任务 0.3 同步脚本防丢失守卫**
  - 描述：`scripts/sync-bootstrap.sh` 修正写反的帮助文字；新增 `--promote`（仓库 → 运行时，先快照到 `~/.pi/backups/pi-workflows/<时间戳>/`）；`--fix` / `--promote` 覆盖 JSON 前做语义比对，目标侧有而源侧缺的角色名 / 节路径时拒绝并列出，需 `--force`；目录可用环境变量覆盖以便测试。
  - 验收：临时目录 5 场景实测通过（一致 / 运行时缺角色被拒 / `--force` 覆盖 / `--promote` 带备份 / workflow 缺节被拒）；`bash -n` 通过。
  - 文件：`scripts/sync-bootstrap.sh`（可选 `scripts/sync-bootstrap.test.sh`）
- [x] **任务 0.4 计划文档状态行更正**：5 份计划头部 + `docs/INDEX.md` 与实际落地对齐。
  - 文件：`docs/PLAN-AGENT-GOVERNANCE.md`、`docs/PLAN-CHANNEL-UPGRADE.md`、`docs/PLAN-MODULE-FIX.md`、`docs/PLAN-UI-ALIGN.md`、`docs/PLAN-TEAM-DEPLOY.md`、`docs/PLAN-FE-BE-WORKFLOW.md`、`docs/INDEX.md`

### 批次 1：小缺口收尾（~1 天；后端项与前端项无文件冲突，可并行）

- [x] **任务 1.1 超长回复分片**（后端）
  - 描述：`src/core/channels.ts:27` 与 `src/channels/reply-stream.ts:12` 现为 `slice(0, 4000)` 只截断；改为按 UTF-8 字节分片（单条上限沿用企微文本限制）、按序发送、不拆开多字节字符、末行「📎文件:」标记不与正文切断。
  - 验收：5000 字回复分 2 片按序送达、内容无丢失；多字节边界与📎行各有单测。
- [x] **任务 1.2 云效写操作记录 operator**（后端）
  - 描述：云效创建/更新任务（`yunxiao-team.ts`）写审计（operator、工单号、动作、时间），与 advance/prompt 的审计同口径。
  - 验收：审计接口能查到「谁为哪张票建了云效任务」；有单测。
- [x] **任务 1.3 缓存率胶囊数据源**（前端 + 内核）
  - 描述：`web/src/components/chat/TokenCapsules.tsx` 缓存率现显「—」。核实 pi SDK 用量数据是否含缓存读写 token：有 → `/context` 回传 `cachePercent` 并点亮胶囊（<90% 转 danger-soft）；没有 → 隐藏该胶囊，不留占位。
  - 验收：胶囊有值或隐藏，任何情况下不显示「—」；结论写进本文实施记录。
- [x] **任务 1.4 fill-muted 建名**（前端）：`web/src/styles/tokens.css` 增 `--fill-muted`（亮/暗），`button:disabled` 改引用。验收：亮暗主题禁用态一致。
- [x] **任务 1.5 developer 工单级知识过滤**（后端）：`src/core/memory-inject.ts` 对 developer 按工单关键词过滤知识索引条目。验收：单测显示注入条数下降且保留工单相关条目。
- [x] **任务 1.6 nacos 写类工具硬防线**（后端）：只读角色在工具表层面拿不到 nacos 写类工具（不靠描述约束）。验收：analyst 工具表无 nacos 写工具；有单测。**默认硬禁用，owner 可否决**。

### 批次 2：F3 增强 + 字体本地化（~2-3 天，按需项）

- [x] 任务 2.1 定时任务：nextRunAt 计算与错过补跑；ExecutionRecord 落盘。验收：停机错过的任务重启后补跑一次且有记录。
- [x] 任务 2.2 供应商：连接测试抽样多模型 + 结果带时间戳持久化 + 预设目录（厂商 → baseUrl / 常用模型）。验收：测试结果可见时间与模型；预设可选。
- [x] 任务 2.3 技能：列表 mtime 缓存。验收：文件未变更时不重复解析。
- [x] 任务 2.4 知识库：`_index.md` UI 编辑入口（保存 + 冲突提示）；从 `docs/` 扫描导入规范条目；预览链接渲染 + 截断提示。验收：UI 可编辑且冲突可见。
- [x] 任务 2.5 记忆：scope 变更警告；手动添加的抽取进度反馈。验收：改 scope 有确认；抽取中可见进度。
- [ ] **任务 2.6 MiSans 字体本地化——暂缓，待 owner 拍板**：自托管 woff2 会让仓库与安装包增大（估算 5–9 MB：中文字体每字重约 2–3 MB，需 2–3 个字重）；现状为系统字体栈（SF Pro / PingFang），视觉已达标。要做的话：woff2 自托管 + `font-display: swap` + 系统栈兜底。

- [x] 任务 2.7 回复补发片被动 + 主动双灭时返回 partial 让上层兜底，不再静默丢失（批次 1 审查项）
- [x] 任务 2.8 nacos 只读白名单与 nacos-mcp server 工具清单的版本锚定，防服务端新增只读工具被 fail-closed 误拒（批次 1 审查项）
- [x] 任务 2.9 补测试：分片防御分支（单码点超限 / maxBytes ≤ 换行长度）、`runRole` 包装 + guard 装配的全链路集成守护、`knowledgeIndexBlock` items≤1 分支（批次 1 审查缺口）

### 批次 3：前后端工作流收硬（~1 天）

- [x] 任务 3.1 契约一致性硬机器闸：把「一致性附录」升级为自动影响 VERDICT（保留人工复核入口）。验收：契约外端点调用使审查 FAIL。
- [x] 任务 3.2 拆票清单带 project / consumers 结构化字段。验收：fanout 子任务可按端过滤。
- [x] 任务 3.3 存量票补 related 迁移脚本（默认 dry-run）。验收：dry-run 输出预览，确认后才写入。

- [x] 任务 3.4 `agent-guard-chain.test.ts` 去掉进程级 mock——已完成：迁为隔离集成套件 `guard-chain`（`src/guard-chain.integration.test.ts`，真引擎、无替身），`run-integration.sh` 与 `verify.sh` 各接入一步，旧文件删除
- [x] 任务 3.5 `saveProviderTestResult` 改临时文件 + rename 原子写，防并发互覆（批次 2 审查项）
- [x] 任务 3.6 `schedule-history.jsonl` 轮转上限（按大小或条数），读侧不全量加载（批次 2 审查项）
- [x] 任务 3.7 契约硬闸逃生口的页面入口：工单卡上「确认有意新增端点」按钮，写入 contractWaiver 并记确认人与时间（批次 3 遗留：目前只有接口入口，没有页面按钮）

### 批次 4：插件能力补全（~2.5 天，计划详见 `PLAN-PLUGIN-CAPABILITY.md`）

- [x] 任务 4.1 可行性验证：建会话后执行扩展绑定，用官方示例 notify 验证通知能到达事件总线（半天内，不可行则本批重评）
- [x] 任务 4.2 自实现界面通道：通知 → 网页 toast；状态栏 → 对话页胶囊条 / 工单卡；确认 → 提问卡；生命周期事件正常触发
- [x] 任务 4.3 斜杠命令入口：扩展命令进 ⌘K 面板与 `/prompt` 命令桥；直接发 `/cmd` 不再抛错
- [x] 任务 4.4 `verify.sh` 新增「扩展绑定路径」冒烟（SDK 升级回归）
- [x] 任务 4.5 插件加载失败可见 + 连续失败自动停用
- [x] 任务 4.6 peerDependencies 兼容校验（安装 / 升级 / 查新 + 确认卡）
- [x] 任务 4.7 安装作用域：当前 / 全部工作区可选，默认全部；已有条目可推广
- [x] 任务 4.8 敏感插件工具授权时默认确认
- [x] 任务 4.9 治理类钩子按角色 / 项目启用（工作流级扩展配置，频道与定时会话继承）
- [x] 任务 4.10 精选目录
- 验收：pi-token-speed 胶囊条出速度；custom-compaction 或 cc-safety-net 在工单会话生效；pi-web-search 授权后可调用；坏插件可见失败并自动停用；不适配插件确认卡明示

### 批次 5：团队部署阶段 B（需 owner 先拍板）

- 前置拍板：部署位置（内网 / 公网）；首批用户名单与 token 签发；对账是否并入 verify 闸门。
- [ ] 任务 5.1 B1 服务化（launchd / systemd）+ 日志轮转
- [ ] 任务 5.2 B2 数据迁移与备份脚本（先快照再迁移）
- [ ] 任务 5.3 B3 网络开启（`TEAM_PI_BIND`）+ 团队验收
- [ ] 任务 5.4 A4 会话级 workspace 隔离（现为进程级单例）

### 观察项（不排期，触发即做）

- G1-B reviewer/ops bash allowlist：审计采样 1-2 周（至 12-16 / 12-23）后定名单
- 记忆 TTL / supersede 全量机制：**触发条件已满足**（实测记忆 407 条，mem0 单查封顶 200 逐页清点；此前误读为 50——owner 纠正）
- G7 可选增强：每周 `bun outdated` 巡检推送

### 已触发待排期（原观察项）

- [ ] **记忆框架升级·重要性评分**（TODO-MEMORY-UPGRADE §1）：407 条远超「>100 条」阈值，且仅少数条目带 correction/convention 标签（G4 写入分级 12 月才上线）——「相似度注入 6 条」信噪比已下降。做法：metadata 加召回计数 / 衰减因子，memSearch 后按 score × weight 重排，UI 显示分数。规模 ~1 天。

### 设计待选（非开发批次）

- `design-demos/` v12 三方向（dir-1 / dir-2 / dir-3）等 owner 选方向，可混选

## 质量要求

- 每批闸门全绿后独立提交，提交信息写明批次号
- 不改 pi 引擎；旧行为默认不变
- 动运行时配置先快照再发布；内核重启由 owner 执行

## 实施记录

- **批次 0（2026-12-10 15:15）**：已完成并提交。
  - 修复结果：仓库与运行时均为 13 角色 / 13 description，含 fe-developer 与 analyst 契约段；workflow frontend 两节恢复。修复前 `bun test` 有 1 个加载期 error（测试文件读 `developing.frontend.prompt` 为 undefined），修复后 0 error。
  - 运行时发布：旧文件快照在 `~/.pi/backups/pi-workflows/20261210-145936-pre-promote/`；**需 owner 重启内核**，前端票的 fe-developer 角色卡与 frontend 阶段指令才生效（`workflow.json` 仅启动时加载）。
  - 防呆：`src/bootstrap-consistency.test.ts` 变异检查通过（删 fe-developer 变红、恢复变绿）；`scripts/sync-bootstrap.sh` 新增 `--promote` 与防丢失守卫（两个方向，默认拒绝、退出码 3、`--force` 放行），自测 `bash scripts/sync-bootstrap.test.sh` 28 项通过。
  - 闸门：typecheck / `bun test`（516 pass）/ `test:web`（45 pass）/ `build:web` 全绿；`dist/ui` 构建产物与已部署版本一致，无需重新部署。
  - 遗留提示：`.wa-pi/`、`dist/ui.bak2-20261208/`、`dist/ui.bak3-20261209/`、`.agents/skills/` 仍未纳入版本库也未忽略，待 owner 决定提交或加 `.gitignore`。
- **批次 1（2026-12-10 15:50）**：已完成并提交。
  - 1.1 回复分片：新增 `src/channels/chunk.ts`（`chunkByBytes`，按 UTF-8 字节、上限常量 4000，不在码点中间切断、换行优先、📎行独占）；`core/channels.ts` 与 `reply-stream.ts` 两处截断改分片按序发送，单片失败不阻塞、finish 失败不补发（防重复）。说明：仓库内对 4000 只有「字符数」依据，现按字节计（更保守）；流式预览在超限时只显示首片，余片在结束后补发。
  - 1.2 云效写审计：新增 `src/core/call-context.ts`（operator + 工单号的调用上下文桥挂 globalThis，供 jiti 独立实例的扩展读取）；`runRole` 外包 `runWithTicket`；`yunxiao-write.ts` 的创建/更新成功后写审计 JSONL，条目带 `ok` 字段（云效业务级失败 isError 记 `ok:false` + 未成功原因——审查项已修）。
  - 1.3 缓存率：**结论 = 数据可得**。pi SDK 的 `Usage` 有 `cacheRead/cacheWrite`，`AgentSession.getSessionStats()` 已聚合；`/context` 新增 `cachePercent = cacheRead / (input + cacheRead) × 100`（会话累计口径，分母 0 → null）；前端有值点亮、无值整胶囊隐藏，不再出现「—」。
  - 1.4 fill-muted：`--fill-muted` 亮 `#fafafa` / 暗 `#252525`，禁用态改引用，视觉不变。
  - 1.5 developer 知识过滤：`memory-inject.ts` 新增 `knowledgeIndexBlock`（英文 token + 中文 2-gram 关键词匹配；无工单上下文全量；命中为空回退全量并在块内注明）。
  - 1.6 nacos 硬防线：`security.ts` 的 `nacosCallBlocked`（7 个查询工具白名单，写类/未知/缺参 fail-closed）+ `inline-extensions.ts` 的 `nacosGuardExtension`，仅 `readOnly:true` 角色的会话装配（analyst 挂、developer/common-develop 不挂），未改 roles.json。未做工具表级删除（引擎的 codemode/tool-search 通道仍有旁路，且会连带砍掉查询能力）；owner 若要表内不可见，可叠加 activeTools 过滤，回退点 = 撤掉 `agent.ts` 里 `nacosGuardForRole` 一行。
  - 审查结论：必须修 1 处（测试少 await）已修；建议项与测试缺口转成任务 2.7–2.9。
  - 闸门：typecheck / `bun test`（571 pass）/ `test:web`（47 pass）/ `build:web` 全绿；`dist/ui` 已重新构建并作为独立提交部署。
  - 运行时发布：`yunxiao-write.ts` 属于随 bootstrap 分发的扩展，已 `sync-bootstrap.sh --promote`（旧文件自动快照）；**需 owner 重启内核**后本批内核侧改动才生效。
- **批次 2（2026-12-10 16:20）**：已完成并提交（2.6 暂缓待拍板）。
  - 2.1 定时任务：`scheduler.ts` 新增 `nextCronRun` / `missedCronRun` / `reconcileMissedTasks`（启动时补跑，执行前重读盘上状态复核，防与 tick 抢跑后重复执行——审查项已修）；逐次执行记录落 `schedule-history.jsonl`（追加写、单行原子）；`GET /schedule` 回传 `nextRunAt`、新增 `GET /schedule/history`；页面显示「下次」与最近执行（补跑带标记）。从未运行过的任务只回看 24h，防风暴。
  - 2.2 供应商：连接测试抽样首/中/末最多 3 个模型逐个探测，结果带时间戳按供应商持久化；预设目录只收录仓库内有依据的 2 家（zai、anthropic），其余不编造。
  - 2.3 技能：解析结果按（mtime + size）缓存，键为绝对路径；遮蔽/启用语义每次重算。
  - 2.4 知识库：索引编辑（内容指纹冲突 → 409 + 差异概要 + 只能重新加载，不静默覆盖；临时文件 + rename 写回）；从 docs/ 扫描导入（显式触发，排除 archive，已收录默认不勾选）；预览链接渲染（仅 http(s) 外链，其它 scheme 一律纯文本，引号转义——审查发现的 XSS 已修）与截断提示。
  - 2.5 记忆：scope 变更前确认；手动添加的记忆经 SSE 广播阶段帧（排队/抽取中/完成/失败），帧只带阶段与请求号，失败原因脱敏（审查项已修）。
  - 2.7 回复分片失败片：主动通道退避重试一次，仍失败记「第 i/n 片丢失」并带 partial 信息；首片已发不算失败，不触发全量重发。
  - 2.8 nacos 白名单来源锚定：离线快照 `docs/nacos-mcp-tools.snapshot.json` + 来源常量，测试断言白名单与快照一致。
  - 2.9 补测试：分片防御分支、`knowledgeIndexBlock` items≤1 回退、`runRole` 上下文 + guard 装配全链路（`agent-guard-chain.test.ts`）。
  - 审查结论：必须修 1 处（预览链接 XSS）已修；另修补跑重复执行、SSE 帧泄漏内网地址；其余建议项转任务 3.4–3.6。
  - 闸门：`bash scripts/verify.sh --web` 全部通过（含三套隔离集成测试、路由快照 110 条、前端 69 测试）；`dist/ui` 已重新构建并独立提交。
  - 运行时发布：本批未改随包分发的扩展，无需同步运行时；**内核侧改动需 owner 重启内核后生效**。
- **批次 3（2026-12-10 17:10；3.4 于 17:50 补做）**：已完成并提交。
  - 3.1 契约硬闸：`contract.ts` 新增纯函数 `extractApiPathsWithSource` / `nearestContractEndpoint` / `contractGateDecision`；done 阶段「契约已就绪 + 实际调用契约外端点」直接改写为 FAIL，结论带依据（端点、文件:行、契约里最接近的端点）；契约未就绪或需人判断的保持软附录。证据口径只认非测试、非 mock 源码里的显式调用（注释与纯字符串声明不算——审查发现的系统性误判已修）。逃生口 `contractWaiver`：`POST /meta` 设置时记录确认人与时间并落审计；回炉 developing 时作废并发 `contract-waiver-voided` 通知（不静默撕毁人工决定）。逃生口目前只有接口入口，页面按钮未做。
  - 3.2 结构化字段：工单与拆票建议带可选 `consumers`（消费端，归一口径与契约一致），fanout 子任务带可选 `project`（所属端）/`consumers`；需求聚合卡可按端筛选，拆票弹窗显示消费端；`POST /tickets` 也走归一（防字符串落盘把页面搞崩）。
  - 3.3 迁移脚本：`scripts/backfill-related.ts`（默认 dry-run；`--apply` 前快照 + 原子写；对 `~/.pi` 的硬护栏改用真实路径比对，符号链接绕过已堵）+ 自测 `scripts/backfill-related.test.sh`（28 项）。**未对真实数据执行**，需要时由 owner 指定数据目录运行。
  - 3.5 `saveProviderTestResult` 改临时文件 + rename 原子写；3.6 执行记录超 1MB 自动轮转（老一半进 `.old`），读侧按块从尾部读、多字节字符跨块不撕裂（审查发现的静默损坏已修）。
  - 审查结论：必须修 3 处（尾读撕裂、护栏符号链接绕过、硬闸误判）已修；另补逃生口追责、回炉通知、建票归一。
  - 闸门：`bash scripts/verify.sh --web` 全部通过（全量单测 661、三套隔离集成、路由快照、前端 70 测试）；`dist/ui` 已重新构建并独立提交。
  - 3.4（补做）：放弃「让替身恢复」的思路，改为迁入隔离集成套件 `guard-chain`（`src/guard-chain.integration.test.ts`，独立进程 + 临时目录 + 真引擎，4 个用例原样保留），`run-integration.sh` 新增套件、`verify.sh` 新增一步，旧测试文件删除，仓库内不再有针对引擎包的进程级 mock。验收：隔离套件 4 pass；非隔离全量 `bun test` 657 pass / 7 skip、4 秒结束；`verify.sh --web` 全部通过。
