# 统一决策阶段二：保存、恢复与网页/桌面提问 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 把阶段一的决策机制接到网页/桌面提问入口：提问落盘为决策记录、待确认列表跨会话可见、两卡并发不覆盖、刷新重连从持久记录恢复、取消即终止、十种状态可辨。

**架构：** 后端三层增量——①decision-store 扩展（cancelDecision/cancelled 字段、签发清单校验、ScanResult 可观测）；②decision-board（十态推导纯函数 + 列表查询）；③kernel 持锁自检接线（启动时以服务身份 acquire 决策锁并全程持有，写路径统一过闸）+ REST/SSE 决策 API + ask-gate↔decision 桥（ask_user 落盘为记录，ask 帧带 recordId）。前端：抽公共 AskCard 替换 Chat.tsx/ConvsPage.tsx 两处重复渲染，新增待确认列表面板。十态由 `deriveDecisionState` 纯函数从记录推导，前端不做第二份状态逻辑。

**技术栈：** Bun + TypeScript、bun test（后端）、vitest（前端组件，`bun run test:web`）、SSE（既有 lib/sse 与 core/bus emit）、不新增 npm 依赖。

**规格：** `docs/superpowers/specs/2026-12-14-user-decisions-design.md`（阶段二 = "保存、恢复与网页/桌面提问"行；执行者两份都读）
**前置：** 阶段一已合入 main（`src/core/decision-*.ts`、`ask-gate.pauseAsksOf`、995 测试基线）。

## 全局约束

- 通过条件（规格原文）：两端同一列表，刷新、重启、两卡并发均不丢，取消不继续。
- 十态固定顺序（优先级从高到低，命中即返回）：撤销 → 失败 → 待核实 → 完成 → 失效 → 执行中 → 部分完成 → 已批准未执行 → 已答 → 待答。
- 取消不继续：cancelDecision 后不再接受新答案与新签发；已成功项不回退。
- 决策 API 是唯一网页/桌面写入口；前端不得绕过 API 直写文件。
- kernel 是"每工作区一个决策写入服务"的那个服务：启动 acquire、持有 token、写路径过 assertWriter，重启凭死 pid 领取遗留锁。
- ask_user 每次调用创建一条决策记录（kind:"question"，items 允许空数组）；ask 帧新增 `recordId` 字段（老前端忽略未知字段，向后兼容）。
- 答案提交双写：POST /ask → submitAnswers（落盘）→ resolve（唤醒 agent）；落盘失败不 resolve、返回 500，agent 走 90 秒超时（不假装成功）。
- 刷新恢复 = 前端 mount 时 GET /decisions 重建列表 + SSE 增量维护；不做 localStorage 缓存。
- 决策模块无模块级内存状态（kernel 持有的锁 token 除外——它是运行时身份，不是决策数据）。
- 所有写入 tmp+rename 原子替换；不新增 npm 依赖；后端测试 `bun test <文件>`，前端 `bun run test:web`。
- UI 遵循项目既有暗色基调（#1a1a1a 系、amber 主色、IBM Plex Mono 数字、安静行内操作）；十态徽标用中性色区分，不用红绿大色块。
- 提交三关：bun test 全绿 + tsc --noEmit + build:web（仅限 worktree；绝不在主目录跑 build:web）。

## 审查重点（规格隐含、最易伤用户的五类输入）

1. **两卡并发**：两个未决提问同时存在时，新卡不得覆盖旧卡，旧卡仍可先答（任务 5）。
2. **刷新/重连**：答题后刷新页面，列表与状态从 GET /decisions 重建，不重复弹、不丢卡（任务 6）。
3. **取消语义**：已取消的记录：提交答案得拒、checkActionAllowed 拒绝、UI 不再出现可点选项（任务 1+6）。
4. **kernel 重启**：持锁服务重启后，遗留锁（死 pid）可领取，期间第二个服务写入被拒（任务 3，阶段一通过条件在真实 kernel 路径复验）。
5. **落盘失败不装成功**：submitAnswers 抛错时 POST /ask 返回 500 且 agent Promise 不落定（任务 4）。

---

## 文件职责

| 文件 | 动作 | 职责 |
|---|---|---|
| `src/core/decision-store.ts` | 修改 | +`cancelDecision(id, by, reason)`（写 `cancelled:{by,at,reason}` + resumeFlag→"none"）；approveItems 校验 itemIds ⊆ record.items 且非空；submitAnswers 在 cancelled 后返回新 reason `"cancelled"` |
| `src/core/decision-resume.ts` | 修改 | ScanResult 增加 `answered: string[]`（已答未签发）与 `claimedCount` 观测 |
| `src/core/decision-board.ts` | 创建 | `deriveDecisionState(record, now): DecisionState` 十态纯函数；`listDecisions(filter?)` / `listSessionDecisions(sessionKey)` 读 records/ 推导列表 |
| `src/core/decision-gate.ts` | 创建 | kernel 决策写闸：`initDecisionGate(workspace)`（acquire+持有 token，死 pid 领取）、`guardedWrite<T>(fn)`（assertWriter→执行→写后回读 token 自检→异常时重取锁一次重试） |
| `src/kernel.ts` | 修改 | 启动时 `initDecisionGate(currentWorkspace)`；注册决策路由；决策事件接 bus |
| `src/routes/decisions.ts` | 创建 | `GET /decisions?session=`、`GET /decisions/:id`、`POST /decisions/:id/answers`、`POST /decisions/:id/cancel`；写路径经 decision-gate；变更 emit bus `pi:decision` |
| `src/core/ask-gate.ts` | 修改 | ask_user 工具落盘决策记录（经 decision-gate），ask 帧 +`recordId`；POST /ask 桥接 submitAnswers；pauseAsksOf 场景复用 pauseForDecision 语义 |
| `web/src/components/chat/AskCard.tsx` | 创建 | 公共提问卡：单/多问渲染、选项/自由输入/取消、状态徽标、答案冲突提示 |
| `web/src/components/chat/DecisionList.tsx` | 创建 | 待确认列表面板：按到期排序、十态徽标、点击展开对应卡 |
| `web/src/components/Chat.tsx` | 修改 | 删除本地 ask 卡块，换 AskCard + DecisionList |
| `web/src/components/ConvsPage.tsx` | 修改 | 同上 |
| `web/src/components/chat/useStream.ts` | 修改 | 解析 ask 帧 recordId 与 `pi:decision` 事件，维护决策列表状态 |
| 测试 | 创建/修改 | 各模块同名 `.test.ts`；`src/routes/decisions.test.ts`；`src/core/decision-phase2.integration.test.ts`；前端 `AskCard.test.tsx`、`DecisionList.test.tsx` |

## 接口（已定签名，实现者不得改名）

```ts
// decision-store.ts 增量
cancelDecision(id: string, by: string, reason: string): boolean
  // 记录不存在→false；已 cancelled→true（幂等）；写 cancelled:{by,at,reason} + resumeFlag:"none"
  // 之后 submitAnswers → {ok:false, reason:"cancelled"}；setApproval → false
// DecisionRecord 增加可选字段 cancelled?: { by: string; at: number; reason: string }（向后兼容，旧记录合法）
// submitAnswers reason 联合类型扩为 "answered" | "expired" | "not-found" | "cancelled"
// approveItems 签发前置校验：itemIds 非空且 ⊆ record.items 的 itemId，否则 false 不落盘

// decision-resume.ts 增量
// ScanResult 形状改为 { manual: string[]; paused: string[]; answered: string[]; claimedCount: number }

// decision-board.ts（新）
export type DecisionState = "cancelled" | "failed" | "verify" | "done" | "expired"
  | "executing" | "partial" | "approved" | "answered" | "pending";
export const STATE_LABEL: Record<DecisionState, string>;
  // 撤销/失败/待核实/完成/失效/执行中/部分完成/已批准未执行/已答/待答
export function deriveDecisionState(record: DecisionRecord, now: number): DecisionState;
export function listDecisions(filter?: { sessionKey?: string }): Array<DecisionRecord & { state: DecisionState }>;
  // 读 DECISION_DIR()/records/，半截 JSON 跳过；按 deadlineAt 升序，无 deadline 的排最前
export function listSessionDecisions(sessionKey: string) // = listDecisions({sessionKey}) 便捷封装，按 origin.session 匹配

// decision-gate.ts（新）
export function initDecisionGate(workspace: string): { ok: true } | { ok: false; reason: "multi-host" | "held" };
  // acquire 失败时 kernel 启动继续但决策写 API 一律 503（读不受限）
export function gateReady(): boolean;
export function guardedWrite<T>(fn: () => T): T;
  // assertWriter→fn()→写后回读 token 自检；锁丢失时重 acquire 一次（死 pid 领取）再执行一次 fn；再失败 throw
export function currentWorkspaceName(): string;

// routes/decisions.ts（新，路由表注入方式与既有 routes 一致）
// GET  /decisions?session=<key>   → { decisions: Array<{id,state,label,deadlineAt,planVersion,workspace,origin,summary}> }
// GET  /decisions/:id            → 完整记录 + state（半截/缺失 404）
// POST /decisions/:id/answers    → body {by, values}；submitAnswers 结果 1:1 映射 200/409/410/404/423
// POST /decisions/:id/cancel     → body {by, reason?}；cancelDecision 结果映射 200/404
// 全部写路径经 guardedWrite；每次变更 emit(bus, "pi:decision", {id, state})

// ask-gate.ts 增量
// createAskUserTool 内：ask 触发时经 guardedWrite 创建 kind:"question" 记录
// （origin:{task:"ask",session:sessionKey,step:"ask_user"}，source:"web"，deadlineAt=now+48h，items:[]，
//  planVersion:0，accountId:"da-kernel"），ask 帧 payload 增加 recordId；创建失败时降级为纯内存 ask（不阻塞提问）
// POST /ask（routes/agent.ts）：存在 recordId 时同时 submitAnswers（失败返回 500 不 resolve）；
// 卡片关闭（answer:"__cancel__"）→ cancelDecision(id,"user","card-dismissed")
```

---

### 任务 1：store 扩展——取消、签发校验、扫描可观测（0.5 人日）

**文件：** 修改 `src/core/decision-store.ts`、`src/core/decision-resume.ts`；测试 `src/core/decision-store.test.ts`、`src/core/decision-resume.test.ts`

- [ ] **步骤 1：失败测试**——五条断言：①`cancelDecision` 后 `submitAnswers` 返回 `{ok:false,reason:"cancelled"}`；②`setApproval` 返回 false 且落盘记录 `approval===null`；③`cancelDecision` 幂等（二次 true）；④`approveItems(id,"da-1",[],now)` 与含 ghost itemId 均返回 false 且 `approval===null`；⑤`scanUnfinished()` 返回含 `answered`（已答未签发记录 id）与 `claimedCount:number`；⑥`removeAccount` 联动清理各 allowlist 中该账号旧编号（阶段一遗留必带项⑤，清理后 `canApprove` 对旧编号为 false）。
- [ ] **步骤 2：运行确认失败**（cancelDecision 等不存在）
- [ ] **步骤 3：实现**——按接口节；cancelled 写入走既有 tmp+rename 整记录读改写；resumeFlag→"none" 同文件一并落盘；scanUnfinished 在遍历中把"有 answers 且无 approval"的 id 收入 answered、claimed 计数；removeAccount 清理 allowlist（decision-accounts.ts，读写同一编码路径构造）。
- [ ] **步骤 4：运行确认通过**（两测试文件全绿，phase1 集成测试不回归——注意 ScanResult 形状变更需同步 phase1 集成测试的解构，属允许的连带修改）
- [ ] **步骤 5：Commit** `feat(decision): 取消语义、签发清单校验与扫描可观测`

**验收：** cancelled 后任何写路径拒绝；answered/claimed 可观测；既有 995 基线不回归。

### 任务 2：decision-board——十态推导与列表查询（0.5 人日）

**文件：** 创建 `src/core/decision-board.ts`；测试 `src/core/decision-board.test.ts`

- [ ] **步骤 1：失败测试**——构造十条记录分别命中共结态各一态，断言 `deriveDecisionState` 返回值与 `STATE_LABEL` 中文一致；优先级用例：已取消但 items 全 done → "cancelled"（取消优先于完成？否——固定顺序撤销最高，按约束执行并断言）；`now>deadlineAt` 无答案 → "expired"；部分 done → "partial"；任一 verify → "verify"；`listDecisions` 半截 JSON 跳过不抛错；`listSessionDecisions` 按 origin.session 过滤；排序按 deadlineAt 升序。
- [ ] **步骤 2：运行确认失败**（模块不存在）
- [ ] **步骤 3：实现**——纯函数无 IO（derive），list 系列读盘容错与 decision-store 同哲学；每条记录输出 `{...record, state}`。
- [ ] **步骤 4：运行确认通过**
- [ ] **步骤 5：Commit** `feat(decision): 十态推导与决策列表查询`

**验收：** 十态×优先级全部有失败测试转通过的用例；列表对损坏文件免疫。

### 任务 3：decision-gate——kernel 持锁自检接线（0.5 人日）

**文件：** 创建 `src/core/decision-gate.ts`；修改 `src/kernel.ts`（启动挂载）；测试 `src/core/decision-gate.test.ts`

- [ ] **步骤 1：失败测试**——①`initDecisionGate("projA")` 后 `gateReady()` true 且锁文件持有者为 kernel；②第二个进程内 `acquireDecisionLock("projA")` 返回 held；③`guardedWrite(fn)` 正常执行 fn 并返回值；④模拟锁被删（直接 unlink 锁文件）后 `guardedWrite` 重取锁成功执行；⑤multi-host 场景（手写外 host 锁文件）`initDecisionGate` 返回 `{ok:false,reason:"multi-host"}` 且 `gateReady()` false。
- [ ] **步骤 2：运行确认失败**
- [ ] **步骤 3：实现**——按接口节；token 存模块内（运行时身份豁免"无内存状态"，头注释声明）；kernel.ts 仅一行启动挂载（当前工作区名从既有 workspace 状态取）。
- [ ] **步骤 4：运行确认通过**（kernel.ts 改动后全量 bun run test 不回归）
- [ ] **步骤 5：Commit** `feat(decision): kernel 持锁自检写闸`

**验收：** 阶段一"第二个服务不能写"在 kernel 真实启动路径成立；锁丢失自愈。

### 任务 4：决策 REST API + SSE 事件（0.5 人日）

**文件：** 创建 `src/routes/decisions.ts`；修改 `src/kernel.ts`（路由注册）；测试 `src/routes/decisions.test.ts`

- [ ] **步骤 1：失败测试**——以既有路由测试模式（直接调 handler）：①GET /decisions 返回 board 列表且带 label；②GET /decisions/:id 对半截记录 404；③POST answers 成功映射 200、二次异值 409、过期 410、缺失 404、cancelled 423；④POST answers 时 `gateReady()===false` → 503；⑤POST cancel 映射 200/404；⑥每次写后 bus 出现 `pi:decision` 事件（订阅断言）；⑦落盘抛错（临时把 DECISION_DIR 指向只读目录）→ 500 且不 resolve 语义（返回体 error）。
- [ ] **步骤 2：运行确认失败**
- [ ] **步骤 3：实现**——按接口节；写路径全部包 guardedWrite；路由风格照 meta.ts/agent.ts 既有模式。
- [ ] **步骤 4：运行确认通过**
- [ ] **步骤 5：Commit** `feat(decision): 决策 REST API 与 SSE 事件`

**验收：** 映射表逐条有断言；503/500 两类失败不装成功。

### 任务 5：ask-gate ↔ decision 桥（0.5 人日）

**文件：** 修改 `src/core/ask-gate.ts`、`src/routes/agent.ts`；测试 `src/core/ask-gate.test.ts`（增补）

- [ ] **步骤 1：失败测试**——①ask_user 触发后 DECISION_DIR 出现 kind:"question" 记录且 origin.session 正确；②ask 帧含 recordId；③POST /ask（带 recordId）后记录 answers 落盘且 agent resolve 值不变（"用户回答：X"契约保持）；④gateReady false 时 ask 仍可用（降级纯内存，帧无 recordId）；⑤card-dismissed 路径调 cancelDecision。
- [ ] **步骤 2：运行确认失败**
- [ ] **步骤 3：实现**——按接口节；降级路径必须 try/catch 包创建，绝不阻塞提问；routes/agent.ts 的 /ask 在 resolve 前先落盘。
- [ ] **步骤 4：运行确认通过**（ask-gate 既有用例 + decision-resume 用例不回归）
- [ ] **步骤 5：Commit** `feat(decision): ask_user 落盘桥接与帧扩展`

**验收：** 每个提问自愈为可恢复记录；提问永不因决策层故障而失败。

### 任务 6：前端公共提问卡 + 待确认列表（1.5 人日）

**文件：** 创建 `web/src/components/chat/AskCard.tsx`、`web/src/components/chat/DecisionList.tsx`；修改 `web/src/components/Chat.tsx`、`web/src/components/ConvsPage.tsx`、`web/src/components/chat/useStream.ts`、`web/src/style.css`；测试 `web/src/components/chat/AskCard.test.tsx`、`DecisionList.test.tsx`（vitest）

- [ ] **步骤 1：失败测试**——AskCard：①渲染 question/options；②点选项回调带值；③自定义输入提交；④取消按钮回调；⑤已 cancelled 记录渲染只读徽标、选项禁用；⑥多问 props 渲染多题。DecisionList：⑦按 deadlineAt 升序渲染；⑧十态徽标 label 正确；⑨`pi:decision` 事件增删条目（mock SSE 回调）；⑩两卡并存渲染两行不互相覆盖。前端测试跑 `bun run test:web`。
- [ ] **步骤 2：运行确认失败**（组件不存在）
- [ ] **步骤 3：实现**——AskCard/DecisionList 为纯受控组件（props 进、回调出，不发请求）；Chat.tsx 与 ConvsPage.tsx 删除各自 `gate-float ask-card` 重复块换用公共组件；useStream 解析 recordId 与 `pi:decision` 维护列表 state；样式入 style.css 既有暗色体系（徽标用中性灰阶+amber 强调当前待答）。
- [ ] **步骤 4：运行确认通过**（test:web 全绿 + bun x tsc --noEmit）
- [ ] **步骤 5：人工验收步骤（实现者执行并在报告记录）**——`bun run dev:web`（9801，不碰 dist/ui）：开两会话各触发一问验证并发；刷新页面验证列表重建；点取消验证卡片转只读。截图存 /tmp。
- [ ] **步骤 6：Commit** `feat(web): 公共提问卡与待确认决策列表`

**验收：** 两处重复渲染消失（grep 无 ask-card 内联块）；组件测试 10 条全绿。

### 任务 7：阶段二端到端验收（0.5 人日）

**文件：** 创建 `src/core/decision-phase2.integration.test.ts`

- [ ] **步骤 1：编写通过条件集成测试**（进程内即等价重启/刷新）：
  - 两端同一列表：board.listDecisions 与 routes handler 输出一致（同 DECISION_DIR）；
  - 刷新恢复：回答后重新 `listSessionDecisions` 状态为"已答"，无 answers 副本丢失；
  - 两卡并发不丢：同 session 两条 question 记录并存，分别提交各自 answers 互不覆盖；
  - 取消不继续：cancel 后 submitAnswers "cancelled"、setApproval false、deriveDecisionState "cancelled"；
  - 重启不丢：重新 initDecisionGate + listDecisions 记录仍在、持锁恢复；
  - ask_user→记录→/ask 回答→列表"已答"全链路。
- [ ] **步骤 2：运行**——若失败即上游 bug，BLOCKED 上报
- [ ] **步骤 3：确认通过** + 全量回归（bun run test + bun run test:web + tsc）
- [ ] **步骤 4：Commit** `test(decision): 阶段二通过条件集成验收`

**验收（= 阶段二退出条件）：** 六条集成用例全绿；全量回归无回归；浏览器人工验收记录在案。

## 责任与时间（阶段二明细）

| 任务 | 责任人 | 估算 |
|---|---|---|
| 1 store 扩展 | 平台负责人 | 0.5 |
| 2 decision-board | 平台负责人 | 0.5 |
| 3 decision-gate 接线 | 平台负责人 | 0.5 |
| 4 REST/SSE API | 平台负责人 | 0.5 |
| 5 ask-gate 桥 | 平台负责人 | 0.5 |
| 6 前端卡片与列表 | 前端负责人 | 1.5 |
| 7 端到端验收 | 平台负责人 | 0.5 |

合计 4.5 人日，落在规格"3–5 人日"区间内；任务 6 依赖 4/5 的 API 形态，任务 7 依赖全部。

## 阶段三衔接（写进账本，不在本计划展开）

- 企微桥与定时暂停（阶段四）复用 decision-board 与 REST 语义；
- 云效执行接线（阶段三）在 guardedWrite 内进行，签发校验已前置；
- 浏览器级实测仍以人工验收步骤承载，项目级 playwright 引入与否属阶段三后决策。
