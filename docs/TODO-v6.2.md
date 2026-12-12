# team-pi-agent 待办（2026-09-17 规划）

> 来源：v6.1 后讨论——前后端联动闭环、项目规范体系、桌面端。按依赖排序，v6.2 主体是 1-5。

## v6.2 五项主体现状对账（2026-12-14 复核）

1. loadWorkflow 深合并：**仍未做**——src/core/workflow.ts:38 仍只读全局 `WF_ROOT/workflow.json`，全仓无项目级覆盖/深合并。
2. related 字段：**已做**——src/core/tickets.ts:12 `related?: string[]`；src/routes/tickets.ts:267-272 patch 通道（数组=全量替换、[]解除）；web/src/components/Board.tsx:236 卡片 `⇄` 徽章 + 右键改关联（Board.tsx:203，同 sprint 内选）。
3. relatedContext(id)：**被后来方案覆盖**——实际落地为 src/contract.ts `relatedSummaryOf(id)`（src/core/agent.ts:894 deployed 时返回 relatedSummary，前端 web/src/model.ts:9 `RelatedSummary`）；cased 上下文注入靠 pi-workflows-bootstrap/workflow.json cased 节第 7 条「关联工单上下文」。
4. cased 合并 + FE testing 人肉：**拆两半**——cased 两端功能点合并已做（workflow.json cased 节第 7 条）；FE testing 人肉门未做：src/core/workflow.ts:66 frontend 覆盖节写死 `auto: cfg.auto`，frontend 节自己的 auto 不生效（仅 risk 节可覆盖 auto，workflow.ts:60）。
5. 迭代闭环度：**已做（形态微调）**——web/src/components/Board.tsx:223-228 `.sprint-closure` 徽章渲染「后端 x/y · 前端 a/b」，位置在筛选栏而非 sprint 分组头部。

### 未认领

- 第 1 项（项目级 workflow 覆盖深合并）：建议并入现行 workflow 覆盖机制重构一并做；顺手修第 4 项残留——workflow.ts:66 改 `auto: cfg.frontend.auto ?? cfg.auto` 一行即让 FE testing 人肉门生效。

## v6.2 前后端迭代闭环（前置 → 主体）

1. ✅ **已完成（2026-12-11，批次 6）**：`getWorkflowFor(project)` 深合并 `projects/<project>/workflow.json`（mtime 缓存、数组整体替换、未知顶层键拒绝），已知项目的阶段解析全部走合并配置——原任务描述：**loadWorkflow 深合并**（前置，~10 行）：支持 `projects/<project>/workflow.json` 覆盖全局 workflow.json，只写差异
2. **related 字段**（~18 行）：Ticket.related[]，走 setTicketMeta patch 通道；看板右键「关联工单」uiPick（同 sprint 内选）；卡片 `⇄ 3824` 徽章
3. **relatedContext(id) helper**（~10 行）：related 票的 picked.md 路径+500字摘要+cased 链接；挂进 /pin 分析 prompt、闭环补齐、developer 自动任务模板（接口契约以 BE 设计要点为准）
4. **cased 合并 + FE testing 人肉**：cased prompt 加「有 related Case 则合并两端功能点为一份文档」；FE 项目 workflow 覆盖 `testing: {auto:false}`（人肉点验后 advance）；BE 不建覆盖=走全局
5. **迭代闭环度**（~8 行）：看板 sprint 分组头部显示 `后端 x/y · 前端 a/b`

## 规范体系（复用 v6.2 机制，无新代码）

6. **AGENTS.md 落地**：FE/BE 各 repo 由 developer 用标准 prompt 生成初稿（构建命令/目录约定/代码风格/禁止事项/测试要求，每条附文件依据）→ MR 人审；analyst/reviewer systemPrompt 补「先读 AGENTS.md / 逐条对照」；FE workflow 覆盖 done.prompt 写验收动作序列（lint+build+逐条对照+设计验收）
7. **缺陷票捷径**：workflow 覆盖支持 done→deployed 直达（跳过 cased/testing），修一行 bug 的票不全流程——防人绕过工具
8. **迭代复盘自动触发**（~20 行，全部复用）：迭代无实体——结束 = 判定函数 `sprintDone(s)`（同 sprint 全部 deployed）。挂点：advance() 到 deployed 成功后查 sprintDone → 首次满足则写一次性 SchedTask `retro:<sprint>`（role:analyst + 复盘 prompt 带迭代名）并 runTask——复用调度器执行/历史/看板可见性；`state.retros:{sprint:at}` 防重跑。归档不做搬移，deployed 列即归档。永不收齐的迭代：可选每周一 sched task 提醒（模式已有，默认禁用）

## 桌面端（独立，~100 行）

9. **Electron 壳**：main.js（单实例锁 + :9800 探测，没起则 spawn `~/.bun/bin/bun run src/kernel.ts` 绝对路径）+ `loadURL("http://localhost:9800/ui/")` + setWindowOpenHandler→shell.openExternal（腾讯文档链接必须）+ 关窗杀子进程；electron-builder.yml（mac arm64）；scripts: `app:dev` / `app:build`。UI 仍由 kernel 服务，壳不打包 dist。不做：托盘/自启/自动更新/自定义标题栏

## 明确不做

- 一票跨两 repo（安全模型：tools×cwd×diff 判定全锚单 worktree）
- 规范评分/度量面板、agent 自动改 AGENTS.md、每票跑复盘
- 桌面端打包 dist/ui、IPC、更新通道
