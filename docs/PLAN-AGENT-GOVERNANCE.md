# 智能体治理计划：工具边界 / 记忆注入 / 自主性分级（PLAN-AGENT-GOVERNANCE）

> 状态：**G0–G7 全部落地**（2026-12-09 六计划批次执行，合并提交 cdcfba7：G1 bb33703 / G2+G4+G5 a4d1c79 / G3+G6 aa7cc91 / G7 aae1026+9558b2e）。G3 两个待拍板项已随实现拍板（见 §9）。遗留：G1-B reviewer/ops bash allowlist（计划定为先采样 1-2 周再定名单）、nacos_call 硬防线、G4 developer 工单级知识过滤与 supersede——去向见 `docs/BATCH-EXEC-2026-12-10.md`。
> 背景：owner 反馈「三方工具和记忆知识库比较混乱」「想确认需求纯粹是个按钮，开发流程有时又擅做主张」。诊断结论：大头不是模型即兴，而是**流程替模型做主**（UI 硬编码每票下发三件套）+ 闸门缺口 + 记忆污染放大观感。

## 1. 诊断摘要（2026-12-09 调研确证，证据见会话记录）

- **流程授权过度**：「开始开发」按钮 UI 硬编码下发「云效创建父任务+子任务」每票无差别；00-04 全套设计文档被 reviewer「文档不一致判 FAIL」事实强制；cased 强制建腾讯文档
- **闸门缺口**：工具级 ask 仅 2 角色 3 工具；云效写窗口 10 分钟连发 N 单（/ask「确认创建」子串匹配自动签发）；reviewer/ops readOnly 却持无 denylist 全开放 bash（空名单=放行）；analyst 经 nacos_call 可达 publish_config；dbx 在 developer/pi 无只读防线
- **记忆污染**：注入无时间戳/来源（mem0 存了 metadata 检索时丢弃）；一次性纠偏即成永久约定（正则门禁、无 TTL）；仅冷启动注入一次（续会话/compact 后消失）且全角色无差别
- **工具配置混乱**：幽灵工具（developer prompt 强制不存在的 codegraph_impact/callers；mem0_search 8 角色死声明、配置变量零注入）；reviewer/ops bash 空名单放行；MCP 三通道 + dbx 三处痕迹 + 扩展双拷贝漂移 + 4 个 .bak；知识库 _index.md 3 条重复/错节

## 2. 抓手 G0：全量体检报告（已完成 2026-12-09）

体检报告：`docs/GOVERNANCE-AUDIT-2026-12-09.md`（逐角色四表交叉核对/硬编码 H1-H11/MCP consumer 矩阵/分级修复清单）。关键新发现：**submit_review 与 zread_* 是幽灵工具**（声明+prompt 强制但不存在）、hlk-touch 等 3 项目零 MCP 启用（FE-BE 前置）、runtime workspace.json 明文 secret（H8 安全项）、ops 的 ES 查询靠 bash curl 直连（修复路径：声明 testlog_* 后撤 bash）。

## 3. 抓手 G1：工具边界修复（基于 G0 清单执行）

- 删幽灵声明：common-develop 4 个 codegraph 死声明（或接线 codegraph-mcp 提供）、mem0_search 8 角色死声明（要么注入 MEM0_SEARCH_CONFIG 接线、要么删声明）——**developer prompt 强制工具与工具表必须一致**
- reviewer/ops 的 bash 加 allowlist（readOnly 角色禁止全开放 bash；security.ts 空名单放行逻辑加告警）
- dbx 防线推广：developer/pi/common-develop 的 dbx_execute_query 配 `role.dbx:{readOnlySql, denyConnections:["生产","prod"]}`（对齐 riskbot 现行配置）
- analyst 的 nacos_call：移除或加只读过滤（readOnly 角色不应触达 publish_config）
- 卫生：退役 dbx 三处痕迹并一、清理 .bak、扩展双拷贝定单一直源（仓库→WF_ROOT 同步脚本校验）
- **G1 执行以 G0 报告「维度 4 修复清单」为准**：A 类（零风险 8 项）直接做；B 类（bash allowlist）先埋审计埋点采样 1-2 周再定名单，ops 先走「声明 testlog_* 后撤 bash」根治路径；C 类（nacos/dbx/reviewer/readOnly 语义）见 §6 待拍板

## 4. 抓手 G2：工具描述规范（半天）

三段式描述规范：**使用场景 + 约束 + 禁止**（借鉴 Wa-PiAgent description 句式）。落地：
- elastic-prod-mcp：补「只读查询；必须带时间范围；禁止 aggregation 深翻」
- generic-mcp 的 nacos_call：写类工具描述从「自带服务端备份」改为「写操作需显式确认；readOnly 角色禁用」
- 全量 MCP 扩展描述过一遍，不合格的修描述（代码级双保险的如 yunxiao-mcp 保持）

## 5. 抓手 G3：工单规模分档 light/full（核心，1 天）

| 行为 | light 档 | full 档（现状） |
|---|---|---|
| 云效父子任务 | 不建 | 创建 |
| 设计文档 | 单文件要点 | 00-04 分册 |
| 腾讯文档 Case | 跳过 | 创建 |
| reviewer 文档闸 | 免文档一致性 FAIL | 现行 |
| 「开始开发」下发指令 | 「按确认范围直接实现」 | 现行两步指令 |

- 建票/picked 确认时选拍（LLM 可建议，人确认）；Ticket 加 `scale` 字段
- Board「开始开发」按档分流下发指令；stageAction 文案微调
- light 档 =「确认需求纯粹是个按钮」的落地：一条消息确认范围 → 直接实现 → 提交审查

> **实施记录（批次 3，2026-12-09）**：已落地。Ticket.scale（缺省 full 不落盘，向后兼容旧票）；建票表单加规模选择器（人选，缺省 full）；workflow.json developing/cased 加 light 覆盖节（复用 risk 节分流模式，resolveStage 加 scale 参数，risk 票整体短路不吃 light）；developing 指令双通道（Board devKickoffPrompt 纯函数 + workflow light 节）同口径；reviewer 文档一致性豁免在 execStage ctx 注入 scaleStageNote（机器闸测试/编译证据不豁免）；cased light 指令跳过 tencent_docs_create 与功能卡；advance 闸门与状态机未动。

## 6. 抓手 G4：记忆注入治理（1 天）

- 注入块加框架：「以下是历史记忆，可能过期，与用户当前指令冲突时以当前指令为准」；每条带日期（mem0 metadata.at 恢复透传）
- 续会话也注入（去掉「仅冷启动」限制）；compact 后重注入（compaction_end 钩子补注）
- 按角色裁剪：tester/testlog 类角色不注入功能索引全量；developer 按工单相关功能过滤（knowledge index 瘦身注入）
- 写入分级：纠偏（一次性）vs 约定（长期）分标签；约定冲突时新标 supersede 旧（TODO-MEMORY-UPGRADE 时序感知轻量版）
- 知识库清理：_index.md 去重 3 条、错节归位；追加入口结构化（防再错节）

## 7. 抓手 G6：三方依赖分级自动升级

原则：**升级自动化程度与破坏风险成反比**（pi SDK 0.84→1.8 教训：引擎类依赖大版本语义变化会炸，必须人工专项）。

| 依赖分级 | 策略 |
|---|---|
| devDependencies（vitest/testing-library/happy-dom 等） | 自动 PR，CI 绿即自动合并（patch/minor） |
| production 依赖（@wecom/aibot-node-sdk 等） | 自动 PR，CI 绿 + 真机冒烟后手动合（minor/patch）；major 手动评估 |
| **pi-coding-agent** | **排除自动升级**：人工评估走 SDK 专项流程（如已完成的五批次升级）；锁 ~1.8.0 |
| **typebox** | **排除**：精确锁 1.3.27（双实例教训） |
| electron / electron-builder | 单独组：打包链验证后手动合 |
| 传递依赖安全告警 | Dependabot alerts 开启，按严重度处理 |

落地：
- `.github/dependabot.yml`（**批次 3 已落地**）：bun 生态（package.json）+ GitHub Actions，每周 schedule；packageRules 分组（dev 一组打包升 / prod 逐个 / pi+typebox+electron 进 ignore，排除理由见文件内注释）；docs/INDEX.md 有摘要行
- 合并闸门：verify.sh 全绿（已有 CI）；prod 依赖合并前跑 smoke.ts 冒烟
- 冲突处理：手动改 package.json 后 Dependabot PR 自动 rebase
- 可选增强：kernel 定时任务加「每周 bun outdated 巡检」推送企微摘要（不依赖 GitHub App 的本地兑底）

## 8. 抓手 G7：插件与 MCP 动态管理（像 WaPi 一样装，P2/P3 级，前置=G1 双拷贝收敛）

与 WaPi 的三个关键差异（in-process 模式）：热加载语义=新会话生效+活跃会话 dirtySessions 标脏重建（安装时提示影响面）；MCP 状态直接读自身配置（无需 shell out）；**插件=可拿 bash/dbx 权限的代码，供应链风险必须闸门管控**。

设计：
1. 扩展两区：内置区（bootstrap 17 个随版本分发）+ 动态区（WF_ROOT/extensions/，WebUI 安装落点）+ manifest 清单（来源/版本/授权角色/启用状态）
2. 安装三通道：npm name@version / git URL / 本地路径；包名校验防注入；禁止 postinstall 脚本（--ignore-scripts）；安装确认卡预览工具清单与敏感权限面
3. MCP 安装 UI 化：MCP 页升级「插件与连接器」——表单添加 server（env 脱敏显示）→ 测试连接 → 启用开关；终结手编 workspace.json
4. 授权绑定：新工具默认不授权任何角色，需在授权角色编辑器勾选（权限进代码原则延伸）
5. 升级检测：定时任务每周查 npm registry，推送升级提醒（**只提醒不自动升**，人工确认后一键升级+会话重建）

## 9. 待拍板子项

- [x] light 档判断权：**已拍板（批次 3）——建票时人选**（建票表单规模选择器，缺省 full；LLM 建议后续批次再做）
- [x] full 档的云效父子任务：**已拍板（批次 3）——改确认制**：developer 先起草父/子任务清单 → ask_user（选项=[确认创建, 需要修改]）确认后再创建（替换旧「直接创建」指令；workflow.json developing.prompt 与 Board 下发指令双通道同步）

## 10. 批次与验收

| 批次 | 内容 | 验收 |
|---|---|---|
| 快赢（~1 天） | G1 + G3 + G4 注入框架文字/时间戳 | typecheck/test 全绿；建 light 票走通「确认→开发→审查」无三件套；记忆注入块带日期与免责框架 |
| 二批（~1 天） | G2 + G4 分级/续会话注入 + G5 知识库清理 | 抽查 MCP 描述合格；续会话有记忆；tester 注入瘦身；_index 无重复 |
| 观察项 | 记忆 TTL/supersede 全量机制 | 触发即做（实际误判案例出现时） |
