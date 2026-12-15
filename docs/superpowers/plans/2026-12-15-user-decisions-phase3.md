# 统一决策阶段三：云效按清单执行与旧入口退出 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 云效创建/更新只经"批准清单→逐项串行执行"一条路：批准即执行、先领取再发起、成功存外部编号、失败即停、歧义转待核实；旧 10 分钟写窗口与全部旧确认入口物理作废；状态镜像证明隔离后保留。

**架构：** ①把扩展内已验证的 MCP stdio 通道与 payload 组装逻辑移植进 kernel（`src/core/yunxiao-mcp-client.ts` + `src/core/yunxiao-exec.ts`），执行器只跑冻结清单内条目；②`POST /decisions/:id/approve`（approveItems 全套核验）批准后自动触发执行，进度经既有 `pi:decision` 事件与 item status 暴露；③旧入口整体删除：扩展两个写工具注册、`/yunxiao/confirm|discard|state|draft` 路由、`/ask` 子串代签发、App.tsx 门控条与自动续跑、`YUNXIAO_TOKEN_UNTIL`/`YUNXIAO_WRITE_DRAFT` 全部读写点；④只读工具（yunxiao-mcp.ts）与状态镜像（yunxiao-sync.ts）不动，镜像以 grep 证据核验隔离。

**技术栈：** Bun + TypeScript、bun test（MCP 用假 stdio 脚本桩，不连真实服务）、不新增 npm 依赖。

**规格：** `docs/superpowers/specs/2026-12-14-user-decisions-design.md`（阶段三 = "云效范围验证和旧入口退出"行 + "云效执行与过渡"节；执行者两份都读）
**前置：** 阶段一/二已合入 main（decision-* 全套、guardedWrite、决策 API、ask 桥、前端卡片）。

## 全局约束

- 通过条件（规格原文）：一个批次一次确认；另一个任务、否定句、旧入口、改方案均不能借权。
- 执行四原则（规格原文钉死）：先持久记录该项已领取，再发起；逐项串行，成功保存外部编号，已成功跳过，失败停在该项；超时/重启/写入结果保存失败时先查远端，不能唯一对应就转待核实，绝不按同名猜测或自动重发；已终态 item 即使授权未 consumed 也跳过（阶段一裁决）。
- 授权三闸并存：approveItems（存活账号+名单+清单校验+30 分钟窗）→ checkActionAllowed（执行时逐项）→ guardedWrite（写路径过闸）。字句/回答永远不签发授权。
- fn 幂等契约（阶段二终审声明）：入 guardedWrite 的 fn 必须幂等——执行器对"发起"动作以 item 领取状态为准（claimed 不再发起），MCP 调用本身不进重试。
- 状态镜像（yunxiao-sync.ts）不改：独立规则、独立记录、不 import decision-*（隔离以 grep 证据核验，写入任务 5）。
- 歧义定义：MCP 超时/网络错误/进程崩溃 = 结果未知 → 该项标 verify 并停止批次；MCP 返回 isError（云效明确拒绝）= 确定失败 → failed 并停止批次；成功 → done + externalRef（工单 id 或 serialNumber）。
- 批准即执行：approve 路由成功后异步触发执行器（不阻塞 HTTP 响应）；进度经 setItemStatus + 既有 pi:decision 事件暴露；重复触发（已在跑/全部终态）返回 409/423。
- 单操作者部署前提：多 operator 共享 kernel 前不得启用决策写入（部署说明写入任务 5）。
- 名单受控配置：allowlist/<workspace>.json 由工作区所有者经本地 admin API 或直接编辑文件维护，默认空（批准被拒直到名单配置）。
- 不新增 npm 依赖；MCP 假桩用仓内 fixture 脚本（spawn node 脚本模拟 JSON-RPC），测试不连真实云效/MCP。
- 提交三关：bun test 全绿 + tsc --noEmit + build:web（主目录禁跑，由控制者部署时统一执行）。

## 审查重点（最易伤使用者的五类）

1. **否定句/字句不能借权**：回答"暂不确认创建"不产生任何授权；授权仅来自 POST approve 显式动作（任务 2 既有 + 任务 5 集成复验）。
2. **重复执行防线**：同一条目绝不二次发起——claimed 拦截 + guardedWrite 重跑语义 + executor 单飞锁（同 record 并发 run 第二次 409）（任务 1+2）。
3. **歧义不猜**：MCP 超时 → verify 停批，绝不自动重发或按标题猜远端对象（任务 1）。
4. **旧入口死透**：删码后旧 confirm 路由 404、子串不再签发、扩展无写工具注册、App 门控条消失（任务 4）。
5. **冻结清单不被篡改**：approve 后 items/payload 不可变（阶段一冻结语义），执行按 record.items 而非调用方参数（任务 2）。

---

## 文件职责

| 文件 | 动作 | 职责 |
|---|---|---|
| `src/core/yunxiao-mcp-client.ts` | 创建 | StdioMcp 移植（spawn npx alibabacloud-devops-mcp-server；initialize 90s / call 120s；isError 透传）；transport 可注入（测试用假脚本） |
| `src/core/yunxiao-exec.ts` | 创建 | payload 组装（space config/customFields/parentId/计划时间——自扩展移植）+ `executeApprovedBatch(recordId)` 逐项串行状态机 |
| `src/routes/decisions.ts` | 修改 | +`POST /decisions/:id/approve`（approveItems 全核验 → 成功后异步触发执行器）+`POST /decisions/:id/run`（手动重跑仅剩 pending 项，全部终态/在跑 409/423） |
| `src/routes/admin.ts` | 修改 | +`GET/POST /admin/decision-allowlist`（受控名单管理，沿用 admin 鉴权） |
| `src/kernel.ts` | 修改 | 注册新路由；启动时移除云效窗口相关残留（如有） |
| `pi-workflows-bootstrap/extensions/yunxiao-write.ts` | 删除 | 旧写工具三件套 + env 窗口 + 草稿 + 自带审计（审计移入执行器） |
| `pi-workflows-bootstrap/bootstrap.ts`（或等价注册点） | 修改 | 移除 yunxiao-write 注册；yunxiao-mcp.ts 只读工具保留 |
| `src/routes/yunxiao.ts` | 修改 | 删 confirm/discard；`/yunxiao/children` 保留（只读） |
| `src/routes/meta.ts` | 修改 | 删 /yunxiao/state、/yunxiao/draft |
| `src/routes/agent.ts` | 修改 | 删「确认创建」子串代签发段；/ask 桥保持阶段二语义 |
| `web/src/App.tsx` | 修改 | 删门控条/轮询/gateDecide/自动续跑段 |
| `web/src/components/chat/AskCard.tsx` | 修改 | 批准清单态：items 非空的记录显示清单摘要 + 「批准清单」按钮（回调给页面发 approve） |
| 测试 | 创建/修改 | yunxiao-mcp-client.test.ts（假桩）、yunxiao-exec.test.ts（状态机全分支）、decisions.test.ts 增补（approve/run）、yunxiao-exit.integration.test.ts（旧入口死透 + 借权矩阵） |

## 接口（已定签名，实现者不得改名）

```ts
// yunxiao-mcp-client.ts（新）
export interface McpCallResult { ok: true; text: string } | { ok: false; kind: "business" | "timeout" | "transport"; text: string };
  // business=isError 真返回；timeout=120s；transport=进程崩溃/连接失败——三态是歧义判定的输入
export class YunxiaoMcpClient {
  constructor(opts?: { command?: string; args?: string[] });   // 默认 npx -y alibabacloud-devops-mcp-server；测试注入假脚本
  call(tool: string, args: Record<string, unknown>): Promise<McpCallResult>;  // 白名单同扩展：create/update/comment
  close(): void;
}

// yunxiao-exec.ts（新）
export function buildCreatePayload(item: DecisionItem, cfg: SpaceConfig): Record<string, unknown>;
  // 移植扩展逻辑：assignedTo 兜底、customFieldValues 兜底、parentId 挂接；纯函数可测
export function buildUpdatePayload(item: DecisionItem, cfg: SpaceConfig): Record<string, unknown>;
export function executeApprovedBatch(recordId: string): Promise<{
  done: string[]; failed: string[]; verify: string[]; skipped: string[]; remaining: string[] }>;
  // 顺序：loadDecisionRecord → 无 approval → throw；逐 item（按 record.items 顺序、限 approval.itemIds）：
  //   终态跳过(skipped) → setItemStatus claimed → MCP call → business 失败=failed 停 →
  //   成功=done+externalRef(解析工单 id/serialNumber) 继续 → timeout/transport=verify 停 →
  //   全部完成→无动作（完成即失效由 checkActionAllowed/consumed 语义承担）
  // 全程 guardedWrite 包 setItemStatus；MCP 客户端按批次创建、finally close
  // 并发单飞：同 record 第二次 run 在首个未终态 item claimed 时返回 remaining（不二次发起）

// routes/decisions.ts 增量
// POST /decisions/:id/approve  body { by, itemIds? }  → 路由内 assignAccountId(by) 幂等映射→approveItems（存活+名单+清单校验）→ 200 {approved:true, run:"started"|skipped}；
//   失败 403（名单/存活）、404、423（cancelled）；itemIds 缺省=全部 pending 项
// POST /decisions/:id/run      → 手动重跑：无 approval 423、在跑或无剩余 409、否则触发执行器 200
// routes/admin.ts 增量
// GET  /admin/decision-allowlist → { workspace, accountIds }
// POST /admin/decision-allowlist → body { accountIds: string[] } → setApproveAllowlist（审计一条）

// ask-gate / 前端约定
// propose_yunxiao_batch 不走扩展：阶段三由 agent 先输出清单文本 + ask_user 征询，
// kernel 不新增 agent 工具（避免会话侧写通道复活）；清单条目由前端「批准清单」按钮
// 从 GET /decisions/:id 读取（items/payload 已在记录里冻结）——见任务 3 的入口设计裁决。
```

**入口设计裁决（控制者，改变原计划草案）**：阶段三**不**给 agent 新增 propose 工具（任何会话侧写通道都是复活面）。批次记录的创建入口 = 决策 API 新增 `POST /decisions`（body: workspace 内 origin/summary/items[]（kind 限 yunxiao.create|yunxiao.update，payload 透传冻结），by=current operator）——只有 admin/本地自动化/受控前端调用；agent 侧引导用户走既有 ask_user 问询 + 由部署者/前端用清单记录发起。MVP 阶段批次记录由调用方（人或脚本）经此 API 创建，agent 只负责起草内容文本。

---

### 任务 1：MCP 客户端移植与执行器状态机（1.5 人日）

**文件：** 创建 `src/core/yunxiao-mcp-client.ts`、`src/core/yunxiao-exec.ts`、测试fixture `src/core/fixtures/fake-yunxiao-mcp.mjs`；测试 `src/core/yunxiao-mcp-client.test.ts`、`src/core/yunxiao-exec.test.ts`

- [ ] **步骤 1：失败测试**——客户端三态（business/timeout/transport，假桩脚本可控返回）；执行器全分支（用临时 DECISION_DIR + 假客户端注入）：批准后逐项 done+externalRef；business 失败→failed 停、后续保持 pending；timeout→verify 停；claimed 拦截二次发起；终态跳过；无 approval throw；payload 组装纯函数（assignedTo/customFields 兜底、parentId、计划时间字段 79/80、流转 100014 补当日）各一条断言。
- [ ] **步骤 2：运行确认失败**
- [ ] **步骤 3：实现**——StdioMcp 从 `pi-workflows-bootstrap/extensions/yunxiao-write.ts:17-81` 移植并抽出 transport 注入点；payload 逻辑自 :143-230 移植为纯函数（space config 从 `resolveYunxiaoConfig`/env 读取，签名如上）；执行器按接口节状态机，全程 guardedWrite 包 setItemStatus，审计逐项写 kernel audit（action `yunxiao.batch.item`）。
- [ ] **步骤 4：运行确认通过**
- [ ] **步骤 5：Commit** `feat(decision): 云效 MCP 客户端与按清单执行器`

**验收：** 状态机分支全覆盖（含歧义三态），假桩不连外网；移植逻辑与扩展原实现行为一致（对照测试锚定兜底值）。

### 任务 2：approve/run 路由与批准即执行（0.5 人日）

**文件：** 修改 `src/routes/decisions.ts`、`src/routes/admin.ts`、`src/kernel.ts`；测试 `src/routes/decisions.test.ts` 增补

- [ ] **步骤 1：失败测试**——approve 成功（种子存活账号+名单）→ 200 且 items 转 approved、执行器已触发（pending→claimed/done 异步，waitFor）；approve 名单外 403；cancelled 423；itemIds 缺省=全部 pending；run 无 approval 423、在跑/无剩余 409；admin allowlist GET/POST 往返。
- [ ] **步骤 2：运行确认失败**
- [ ] **步骤 3：实现**——按接口节；approve→executeApprovedBatch 异步 fire（catch 记日志+verify 兜底）；路由沿用阶段二模式（guardedWrite、pi:decision）。
- [ ] **步骤 4：运行确认通过**
- [ ] **步骤 5：Commit** `feat(decision): 批准路由与批准即执行`

**验收：** 一个批次一次确认即自动执行；名单默认空时批准 403。

### 任务 3：前端批准清单入口与进度（1 人日）

**文件：** 修改 `web/src/components/chat/AskCard.tsx`、`DecisionList.tsx`、两页接线、`style.css`；测试 AskCard.test.tsx/DecisionList.test.tsx 增补

- [ ] **步骤 1：失败测试**——AskCard：items 非空的 recordId 渲染清单摘要（每项 title）+「批准清单」按钮回调；cancelled 隐藏批准按钮。DecisionList：executing/partial 行内进度（done x/y，IBM Plex Mono）。
- [ ] **步骤 2：运行确认失败**
- [ ] **步骤 3：实现**——两页对 items 非空的 ask（recordId 存在）GET /decisions/:id 拉详情，传 items 摘要与 onApprove（POST approve，by=当前登录 operator 名；后端在 approve 路由内 assignAccountId 幂等映射为账号编号再核验名单——前端不做账号逻辑）；进度徽标消费 state+items。
- [ ] **步骤 4：运行确认通过**（test:web 全绿 + tsc）
- [ ] **步骤 5：Commit** `feat(web): 批准清单入口与批次进度`

**验收：** 批准一键完成（不依赖字句）；执行进度实时可见。

### 任务 4：旧入口退出（0.5 人日）

**文件：** 删除 `pi-workflows-bootstrap/extensions/yunxiao-write.ts`（+其两个 test）；修改注册点、`src/routes/yunxiao.ts`、`src/routes/meta.ts`、`src/routes/agent.ts`、`web/src/App.tsx`；测试 `src/core/yunxiao-exit.integration.test.ts`

- [x] **步骤 1：失败测试**——①扩展注册后工具列表无 yunxiao_create_task/yunxiao_update_task/yunxiao_create_comment；②POST /yunxiao/confirm 404；③POST /ask 含「确认创建」不再触发任何 env 签发（YUNXIAO_TOKEN_UNTIL 不出现）；④GET /yunxiao/state、/yunxiao/draft 404；⑤/yunxiao/children 仍 200（只读保留）；⑥grep 断言（测试内 fs 读源码）：YUNXIAO_TOKEN_UNTIL/YUNXIAO_WRITE_DRAFT 全仓零读写点。
- [x] **步骤 2：运行确认失败**（此时旧代码还在，5 红 1 绿——绿的是本来就存在的 children 只读路径）
- [x] **步骤 3：实现删除**——按文件职责表逐个删除/修改；`YUNXIAO_SPACE_CONFIG`/`YUNXIAO_DEFAULT_ASSIGNEE` 保留（执行器消费）；yunxiao-mcp.ts 只读不动。
- [x] **步骤 4：运行确认通过** + 快照更新（routes.snapshot.json 连带入库）+ 全量回归
- [x] **步骤 5：Commit** `feat(decision)!: 云效旧写窗口与全部旧确认入口退出`（App.tsx:121 部分保留：yunxiao-draft SSE 类型仍被 tickets.ts autoPairRelated 只读刷新链消费，见 task-4-report.md）

**验收：** 审查重点④全绿；只读查询与状态镜像不受影响。

### 任务 5：隔离核验、审计、集成借权矩阵与部署说明（1 人日）

**文件：** 修改 `src/core/yunxiao-exit.integration.test.ts`（扩展）；创建 `docs/DECISION-DEPLOY.md`；账本登记

- [ ] **步骤 1：失败测试（借权矩阵）**——同一 workspace 内：另一任务记录的批准不能驱动本批次（checkActionAllowed 按 record 隔离）；改方案（planVersion 变更）后旧 approval 过期失效；否定句回答后无任何 approve 调用（集成：/ask 答"暂不确认创建"→ decisions 无 approved 记录产生）；旧 confirm 路由 404（任务④已钉，此处复验）。
- [ ] **步骤 2：隔离核验（非测试，grep 证据入账本）**——yunxiao-sync.ts 及其调用链不 import decision-*；decision-* 不 import yunxiao-sync。
- [ ] **步骤 3：部署说明文档**——单操作者前提、allowlist 配置方法（admin API/文件格式）、旧窗口作废与旧草稿不继承声明、执行语义（批准即执行/verify 转人工）、audit 位置。
- [ ] **步骤 4：全量回归**（bun test + test:web + tsc）→ **Commit** `test(decision): 阶段三借权矩阵与部署说明`

**验收（= 阶段三退出条件）：** 借权矩阵全绿；镜像隔离 grep 证据入账本；部署说明成文。

## 责任与时间（阶段三明细）

| 任务 | 责任人 | 估算 |
|---|---|---|
| 1 MCP 客户端与执行器 | 云效接入负责人 | 1.5 |
| 2 approve/run 路由 | 云效接入负责人 | 0.5 |
| 3 前端批准入口与进度 | 前端负责人 | 1 |
| 4 旧入口退出 | 云效接入负责人 | 0.5 |
| 5 隔离核验与借权矩阵 | 云效接入负责人 | 1 |

合计 4.5 人日（规格区间 3–5）；任务 2 依赖 1，任务 3 依赖 2，任务 4/5 可与 3 并行（不同文件域）。

## 部署衔接

部署 = bun run build:web + launchctl kickstart 重启 kernel（用户执行）→ 冒烟清单：allowlist 配置 → agent 起草清单 → 决策 API 建批次 → AskCard 批准 → 观察逐项执行与工单号回填 → 取消/verify 路径演练。测试项目先行（规格：先用测试项目演练父项成功、子项超时、重启、撤销、旧版本混用及通知失败，再按工作区试点）。
