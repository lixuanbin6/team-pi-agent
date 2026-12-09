# team-pi-agent v6.2：前后端迭代闭环 × 项目规范 × 复盘自动化

> 前置结论（已定）：迭代 = 已有 `sprint`；关联 = 新增 `related` 字段；不新增实体、不搞一票跨两 repo（安全模型 tools×cwd×diff 判定全锚单 worktree）。
> 缺陷票走捷径防绕过工具；规范内容归各 repo AGENTS.md（MR 人审），kernel 零感知规范内容。

## 1. loadWorkflow 深合并（前置，~10 行，kernel.ts）

`WORKFLOW` 目前是启动快照（kernel.ts:40）。改 `loadWorkflow(project?)`：读 `projects/<project>/workflow.json` 浅合并覆盖全局（per-stage 整段覆盖，不做字段级深合并——一个阶段要么全局要么项目全定义）。

- execStage、advance 的 `cfg` 全部改走 `loadWorkflow(t.project)`（即时读，prompt 模板热更新语义保持）
- NEXT/PREV 表不动：项目覆盖文件里加 `"done": {..., "next": ["deployed"]}` 即实现捷径（第 5 条用）
- 自检：建临时项目覆盖文件断言合并结果

## 2. related 字段 + 看板关联入口（~18 行）

- `Ticket.related?: string[]`；setTicketMeta patch 加 `related`（replace 语义：传全量数组）
- App.tsx 看板右键菜单加「关联工单」：uiPick 列同 sprint 工单（排除自己），确认后 POST /meta
- 工单卡 `⇄ 3824` 徽章（title 显示全部关联号）

## 3. relatedContext(id) 注入对端契约（~10 行，kernel.ts）

helper：related 票的 `picked.md` 路径 + 前 500 字 + `cased` 产物链接。挂三处既有注入点：

- execStage 的 ctx（阶段执行自动带）
- /prompt 首条注入（对话直招时同权）
- developer 自动任务模板（App.tsx）追加「接口契约以 <BE票> 设计要点为准」

BE 票先分析是约定不是强制：有就带，没有就空。

## 4. Case 合并 + FE testing 人肉（配置为主）

- 全局 workflow.json 的 cased prompt 末尾加一句：「上下文含关联工单 Case 时，将两端功能点合并为一份文档输出」
- FE 项目建 `projects/hlk-fe/workflow.json`：`{"testing": {"auto": false}}`——非 auto 既有语义=人推才走、不跑 execStage；BE 不建覆盖走全局

## 5. 缺陷票捷径（复用第 1 条，零新机制）

workflow 覆盖里 `"done": { "role": "reviewer", "auto": true, "gate": "review-pass", "next": ["deployed"] }`。
实现：advance 的流转校验改 `const next = cfg.next ?? NEXT[t.stage]`（~3 行）。看板 stageAction 按 loadWorkflow 的 next 出按钮。

## 6. 迭代闭环度（~8 行，App.tsx）

sprint 过滤器旁/分组头部：`后端 x/y · 前端 a/b`（x=deployed 数，按 ticket.project 前缀或 workspace 归类）。纯前端统计，无接口变更。

## 7. 迭代复盘自动触发（~20 行，全部复用）

- `sprintDone(s)`：同 sprint 全部 `deployed` → 迭代结束；deployed 列即归档，不做搬移
- 挂点：advance() 到 deployed 成功后查 sprintDone，首次满足 → 写一次性 SchedTask `retro:<sprint>`（role:analyst，prompt=复盘模板带迭代名）并立即 runTask——调度器执行/历史/会话历史全复用
- `state.retros: {sprint: at}` 防重跑
- 复盘模板：读本迭代全部 done 产物 FAIL 原因 + 对话人工纠正（"不要/应该/以后都"）→ 重复≥2 提 AGENTS.md 候选条目（证据=工单号+原话），跨项目出现标候补全局 skill；只出清单不改文件
- 永不收齐的迭代：可选周一提醒 sched task（模式已有，默认禁用）

## 8. 规范体系（无新代码，配合 1/7）

- FE/BE 各 repo 生成 AGENTS.md（developer 用标准 prompt 产初稿：构建命令/目录约定/代码风格/禁止事项/测试要求，每条附文件依据）→ MR 人审
- analyst/reviewer systemPrompt 补「先读 AGENTS.md」「逐条对照」；FE workflow 覆盖 done.prompt 写验收动作序列（lint+build+逐条对照+设计验收）

## 实施顺序与量

1 → 2/3/5（一次 commit，~45 行）→ 4/6/8（配置+前端，~20 行）→ 7（~20 行）
kernel ~80 行、App.tsx ~35 行、workflow 配置若干、bun test 自检 2-3 条断言、build:web 验证。

## 9. 桌面端（独立，不在 v6.2 范围，随时可并行）

Electron 薄壳（~100 行，TODO 第 9 项）：main.js（单实例锁 + :9800 探测，没起 spawn `~/.bun/bin/bun run src/kernel.ts` 绝对路径）+ `loadURL("http://localhost:9800/ui/")` + `setWindowOpenHandler→shell.openExternal`（腾讯文档链接必须，否则壳内开白窗）+ 关窗杀子进程；electron-builder.yml（mac arm64 dmg/zip）；scripts `app:dev` / `app:build`。UI 仍由 kernel 服务，壳不打包 dist——发版只发壳。不做：托盘/自启/自动更新/自定义标题栏/IPC。

## 明确不做

一票跨两 repo；规范评分面板；agent 自动改 AGENTS.md；每票跑复盘；迭代归档搬移。
