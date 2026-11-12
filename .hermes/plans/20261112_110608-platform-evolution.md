# team-pi-agent 前后端演进实现计划

> **执行状态（2026-11-12 收官）**：Task 0-7 全部完成，Task 8 终验通过。commit 链：636ad78(T0 快照)→875183d(T1 只读路由+core 接线)→056ee08(T2 写路由三域)→a3e6904(T3+T7 agent 核心/渠道/事件总线)→70f6c92(T4 UI 拆组件)→460ae42(T5 Context+声明式弹层)→a02f742(T6 CSS token)。kernel 2113 行→120 行装配层+core/routes 14 模块；App.tsx 878 行→221 行+components 5 件+lib/state。终验：bun test 30 绿、快照 71 路由/7 导出一致、tsc 11=基线、build:kernel 编译过、9810 真链路 GLM 回复「收到」、浏览器全页面实测。计划外收获：修复 UI_ROOT 相对基准回归（Task 1 引入，9800 生产未受影响）。合并回 main 由用户决定。

> **For Hermes:** 按 Task 顺序在本分支直接实现；每步验证后 commit。

**Goal:** 不改行为的前提下重构 kernel.ts（2113 行单文件）与 App.tsx（878 行），再叠 UI token 收敛与事件总线内核化，为平台化（DAG/多渠道/通用闸门）铺路。

**Architecture:** kernel 按「域」拆模块文件（routes + core 两层），App.tsx 按组件拆文件并收 Context，CSS 收敛 :root token。最后 emit/listeners 升级为一等事件总线（P4 第一步，DAG/渠道层后续迭代）。

**Tech Stack:** Bun + TypeScript（无框架 HTTP+SSE）、React 18 + Vite（无组件库）、纯 CSS（无 Tailwind）。

**分支:** `refactor/platform-evolution`（已建，基于 c8fa5ef，工作区遗留改动已带入）

**调试端口:** 隔离实例 `TEAM_PI_PORT=9810 PI_WORKFLOWS_ROOT=/tmp/pi-evolution-e2e`，绝不碰 9800 生产。

**基线（已验证）:** bun test 30/30 绿、tsc 29 错为存量基线（不新增即可）、build:web 可过。

---

## Task 0: 记录基线与安全网 ✅（本计划落盘即完成）

- [x] 建分支 refactor/platform-evolution
- [x] 基线测试通过（30 pass）
- [x] tsc 存量错误 29 个记入基线（重构后必须仍为 29，不新增）
- [ ] 写快照测试：拆分前先用脚本抓 55 个路由清单 + `bun build` 产物符号表，拆分后 diff 必须一致

## Task 1: P0-a kernel 拆「纯读路由」三域（低风险热身）

**Files:**
- Create: `src/routes/meta.ts`（GET /models /providers /settings /skills /roles /workspaces /schedule /mcp /state /yunxiao/state 等只读 handler）
- Create: `src/routes/history.ts`（GET /history /artifacts /trash /conversations /queue /schedule 相关读）
- Modify: `src/kernel.ts`（删除被搬走的 handler，routes 对象改为 import 合并）

**做法:**
1. 每个域文件导出 `export const routes: Record<string, Handler>`（Handler 类型从 kernel 抽到 `src/types.ts` 或直接 any，先不纠结）。
2. 依赖的只读 helper（loadHist/readHistFile 等）随调用方一起搬或放 `src/core/history-store.ts`。
3. kernel.ts 顶部 `const routes = { ...metaRoutes, ...historyRoutes, ...本地剩余 }`。
4. **验证:** `bun build src/kernel.ts --target=bun --outdir /tmp/pi-check` + `bun test` + 隔离实例 curl 冒烟（/state /roles /history /ui/）+ tsc 仍 29。
5. Commit: `refactor(kernel): P0-a 拆只读路由 meta/history 域`

## Task 2: P0-b 拆「写路由」域（中风险）

**Files:**
- Create: `src/routes/tickets.ts`（POST /pin /advance /worktree /worktree/cleanup /queue/move /stop /meta /trash/restore）
- Create: `src/routes/admin.ts`（POST /settings /skills/toggle /roles/save /roles/delete /providers* /mcp/* /projects/* /workspaces/select /schedule*/wecom-channels/save）
- Create: `src/routes/yunxiao.ts`（POST /yunxiao/confirm /yunxiao/discard + syncYunxiaoStatus/autoPair）
- Modify: `src/kernel.ts`

**做法:** 同 Task 1 模式。写路由依赖可变状态（saveState/upsert 等），先把这些收敛进 `src/core/state.ts` 导出，路由文件 import 使用——**这一步是本次拆分唯一真正的重构动作**，其余全是移动。

**验证:** 同 Task 1 + 云效闸门冒烟（POST /yunxiao/state 只读）+ advance 状态机测试仍绿。
**Commit:** `refactor(kernel): P0-b 拆写路由 tickets/admin/yunxiao 域`

## Task 3: P0-c 拆「agent 核心」（最高风险，最后拆）

**Files:**
- Create: `src/core/agent.ts`（runRole/createSession/disposeSession/watchdog/queues/draining/pendingAsks/createAskUserTool）
- Create: `src/core/sse.ts`（listeners/emit/SSE handler）
- Create: `src/core/channels.ts`（wecom/schedule runner）
- Modify: `src/kernel.ts`（收敛为：常量+装配+fetch 入口，目标 <300 行）

**做法:** 全局 Map/Set（sessions/busyTickets/activeSeqOf…）全部随 agent.ts 走，kernel 其他文件只 import。**不动任何逻辑**，纯移动+import 调整。
**验证:** bun test + 隔离实例全链路：建项目→pin→prompt 一轮（mock 或真 flash 一句话）→SSE 收帧→stop。
**Commit:** `refactor(kernel): P0-c 拆 agent 核心，kernel 收敛为装配入口`

## Task 4: P1-a App.tsx 拆组件文件

**Files:**
- Create: `web/src/components/Board.tsx` `TicketList.tsx` `ExpandRow.tsx` `Chat.tsx`（对应现有四层）
- Modify: `web/src/App.tsx`（只留 NAV/App/Context 装配，目标 <200 行）

**做法:** 函数体原样剪切，import 路径对齐。props 签名先不动（Context 下一步再收）。
**验证:** `bunx tsc --noEmit`（29 基线）+ `bun run build:web` + 隔离实例浏览器点一遍看板/对话。
**Commit:** `refactor(ui): P1-a App.tsx 按组件拆文件`

## Task 5: P1-b Context 收敛 + 去 innerHTML modal

**Files:**
- Create: `web/src/state/AppContext.tsx`（refresh/state/onError/busyList 三层穿透收编）
- Create: `web/src/components/Modal.tsx`（通用弹层组件）
- Modify: `web/src/App.tsx`：openProjModal（:60）与 wtModal（:284）两处 `document.createElement+innerHTML` 改为 React `<Modal>`；Consumer 组件改 useContext 删 props 链

**做法:** Modal 组件 30 行内：overlay+esc 关闭+children。项目选择器逻辑保持，只是宿主从命令式 DOM 换成声明式。
**验证:** 同 Task 4 + 新建项目弹层/选 worktree 弹层手测（这两处是历史上 XSS 面与 bug 高发区）。
**Commit:** `refactor(ui): P1-b Context 收敛穿透 props，innerHTML 弹层改声明式`

## Task 6: P2 CSS token 收敛 + 微交互

**Files:**
- Create: `web/src/style/tokens.css`（:root 15 个左右变量：bg/panel/card/border/text 三阶/accent/info/success/warn/danger + radius/space/duration）
- Modify: `web/src/style.css`（硬编码色值换 var()，hover/active 过渡 120-160ms，拆分过大区块到 components.css）

**基准:** ZCode 中性深色扁平（用户红线：禁高饱和紫）。参考 skill `team-pi-agent-dev` 里 studio-dark-tokens。
**验证:** build:web + 浏览器过一遍暗色对比度 + tsc。
**Commit:** `style(ui): P2 CSS token 收敛，统一微交互时序`

## Task 7: P4-1 事件总线内核化

**Files:**
- Create: `src/core/bus.ts`（on/emit/off + 类型化事件名，~60 行）
- Modify: `src/core/sse.ts`（SSE 变 bus 订阅者）、wecom 推送、schedule 记录改订阅

**做法:** 现有 emit/listeners 平移进 bus，加事件名常量。**不做**：持久化队列、跨进程广播、重放——YAGNI，等真需求。
**验证:** bun test + SSE 帧序列与改造前一致（脚本 diff 两轮会话的帧序列）。
**Commit:** `feat(kernel): P4-1 事件总线内核化，SSE/wecom/schedule 改订阅者`

## Task 8: 终验 + 回归

1. `bun run test` 30+ 全绿；`bun build src/kernel.ts` 过
2. tsc 错误 ≤29（基线）
3. 隔离实例 9810 全功能手测：看板/对话/角色/MCP/云效闸门/定时任务列表
4. `bun run build:web` + 桌面壳 `bun run app:build` 过（打包链路不破）
5. 每个 Task 一个 commit，rebase 干净，合并回 main 由用户决定

---

## 风险与回滚

- **最大风险: P0-c 搬 agent 核心时 Map/Set 引用断裂** → 靠「纯移动不改逻辑」纪律 + 每步 bun test 兜底；出错 `git revert` 单 commit 即回滚。
- **skill 记载历史教训**: 手工搬 1400+ 行曾剪坏结构（kernel-audit-gaps）→ 本次每 Task ≤500 行移动量，超了就再细分。
- **tsc 模糊 patch 咬坏 TSX**（tsx-blackout-patterns）→ TSX 移动用 write_file 整文件，不用 patch 拼接。
- 工作区带入的遗留改动（kernel.ts 自愈逻辑/security createSafeWrite/md.ts 等）是近期已完成功能的收尾，随本分支一起走，不单独拆。
