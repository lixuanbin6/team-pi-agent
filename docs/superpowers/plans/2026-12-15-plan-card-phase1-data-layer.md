# 计划卡重设计 Phase 1（数据层）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 计划卡进度数据变真——kernel 侧结构化 Plan 实体 + `set_plan`/`update_step` 工具上报 + 持久化 + 中止诚实上报；前端删除全部解析/猜测/强制全勾逻辑，收敛到共享 store。视觉除失败/中断状态呈现外保持现状。

**架构：** kernel 新增 plan-store（状态机 + HistFile 持久化）与 plan-tools（模型工具，形状照抄 ask-gate）；`plan` SSE 帧从 `{lines}` 改为 `{plan}`；前端新建共享 planStore（模块级 store + usePlan hook），Chat.tsx / ConvsPage.tsx 双接线收敛到它；降级路径保留（正文 PLAN: 文本仅认显式 done/doing 标记，经泛化卡保护合并）。

**技术栈：** Bun kernel（`src/`）+ React/Vite（`web/`）+ SSE；测试 `bun test`（root 与 web 纯函数 `.test.ts`）。

**规格：** `product/PLAN-CARD-REDESIGN-2026-12-15.md`（执行者两份都读；本计划只覆盖 **Phase 1 数据层**，Phase 2 形态层计划待 Spike 定锚点后另写）

## 规格修订（本计划对规格的 4 处细化，均为 PM 决定）

1. `PlanStatus` 增加 `superseded`（新 `set_plan` 取代仍 active 的旧计划时的归档态），Phase 2 chip 与 aborted 同族灰色呈现——避免把「被取代」谎报成「已中止」。
2. 泛化卡保护规则修订：1 步显式 done 的泛化卡遇多步 active 主计划时**直接忽略**（旧行为是顺带把主计划全勾——那是假勾，违反反目标）。
3. `seqAdvanceK`/`seqAdvance` 整体删除：序贯补勾属于猜测，违反反目标；降级只认显式 done/doing 标记。
4. 流式期间的实时卡更新暂停：delta 路径删除后，降级卡在 `message_end` 时出现（工具制计划仍实时）。已知 UX 时序变化，接受。
5. 状态机补充（终审修复轮裁决）：done 为吸收态——done→pending/doing 的上报被拒绝（工具返回明确错误），防模型重复/乱序上报引发进度回退抖动；failed 允许模型显式更正为 doing/done（真实重试语义优于卡死）；降级同形状合并不回退已 done 步骤。

## 全局约束

- 技术栈不变：web/ React+Vite、src/ Bun kernel、SSE 协议不动（帧 payload 可改）
- Chat.tsx 与 ConvsPage.tsx 功能都保留，且必须收敛到共享实现（planStore）
- 反目标：任何猜测的进度——不自动补勾、不子串推断 doing、回合结束不强制全勾、前端 done 帧不再补勾
- 降级路径仅认显式 done/doing 标记；保留「1 步泛化卡不顶替多步主计划」保护（按修订 2 忽略）
- 活跃计划跨回合存活：send()/新回合不得清空活跃计划（推翻旧守卫决策）
- abort → active 计划置 `aborted` 并广播 plan 帧；已完成步骤保留真实状态
- plan 帧 payload：`{ type: "plan", plan: Plan }`；前端按 `plan.updatedAt` 单调合并，旧帧丢弃
- 存量兼容：无 `plans` 字段的旧历史文件照常工作；旧文本计划恢复走文本 fallback
- Phase 1 视觉保持现状，仅新增 failed/aborted/superseded 的状态呈现（复用现有 `.fail` 样式族）
- Plan/PlanStep 类型在 web 侧做 TS 镜像（跨构建边界不共享代码，类型为惰性镜像；逻辑单一来源在 kernel）
- 验证命令：`bun test`、`bun run test:web`、`bun run typecheck`、`bash scripts/verify.sh`
- 下文行号为 2026-12-15 现状锚点，改动后自然漂移，以符号定位为准

## 审查重点

1. 模型不调工具、只在正文发 `PLAN:` 文本 → 降级产出结构化 Plan，进度只来自显式 done/doing 标记，绝不假勾（任务 1 / 任务 4）
2. 用户中止回合 → 活跃计划变 `aborted`、done 步骤保留、前端 done 处理不再补勾（任务 4 / 任务 5）
3. 内核重启/会话重开 → 活跃计划与归档历史从 `HistFile.plans` 完整恢复（任务 2）
4. plan 帧晚到或乱序（updatedAt 较小）→ 前端丢弃旧帧不回退进度（任务 5）
5. 1 步泛化完成卡在多步主计划活跃时到达 → 主计划保留不被顶替（任务 1）

---

### 任务 1：kernel 计划状态机纯函数

**文件：**
- 创建：`src/core/plan-store.ts`（本任务只做纯函数部分，IO 在任务 2 追加）
- 修改：`src/core/plan-card.ts`（删 `advancePlanK` L38-73、`seqAdvanceK` L24-36、`lastPlanOf` L4；`parsePlanText` 返回元素带显式标记 `{ n, text, done?, doing? }`；`mergePlanK` 保留供降级合并）
- 修改：`src/core/plan-card.test.ts`（删 advancePlanK/seqAdvanceK 用例）
- 测试：`src/core/plan-store.test.ts`

- [ ] **步骤 1：编写失败的测试**

```ts
// src/core/plan-store.test.ts（bun:test）
import { newPlan, applyStep, abortPlan, archiveForReplacement, applyParsedText } from "./plan-store";

test("newPlan：全 pending、status=active、id 存在", () => {
  const p = newPlan("重做计划卡", ["分析现状", "改样式"], 1000);
  assert.equal(p.status, "active");
  assert.deepEqual(p.steps.map(s => [s.n, s.status]), [[1, "pending"], [2, "pending"]]);
  assert.ok(p.id.length > 0);
});

test("applyStep：状态流转与 updatedAt 递增", () => {
  const p0 = newPlan("t", ["a", "b"], 1000);
  const p1 = applyStep(p0, 1, "doing", 2000)!;
  assert.equal(p1.steps[0].status, "doing"); assert.equal(p1.updatedAt, 2000);
  const p2 = applyStep(p1, 1, "done", 3000)!;
  const p3 = applyStep(p2, 2, "done", 4000)!;
  assert.equal(p3.status, "completed");            // 全 done → completed
  assert.equal(applyStep(p0, 9, "done", 5000), null); // 越界 → null
  const pf = applyStep(p1, 2, "failed", 3500)!;
  assert.equal(pf.status, "failed");               // 任一 failed → failed
});

test("abortPlan：active → aborted，步骤状态原样保留", () => { /* done 步骤仍 done */ });

test("archiveForReplacement：仅 active → superseded；终态原样", () => {
  assert.equal(archiveForReplacement(newPlan("t", ["a"], 1000), 2000).status, "superseded");
});

test("applyParsedText：泛化卡忽略 + 显式标记", () => {
  const main = newPlan("主计划", ["a", "b", "c", "d"], 1000);
  // 1 步泛化 done 卡 + 多步 active 主计划 → 忽略（修订 2：不再顺带全勾主计划）
  const r1 = applyParsedText(main, { title: "执行计划", steps: [{ text: "执行计划", done: true }] }, 2000)!;
  assert.equal(r1.changed, false);
  assert.deepEqual(r1.plan.steps.map(s => s.status), ["pending", "pending", "pending", "pending"]);
  // 无主计划时：显式标记生效，未标记的保持 pending（不补勾）
  const r2 = applyParsedText(null, { title: "t", steps: [{ text: "a", done: true }, { text: "b" }] }, 2000)!;
  assert.equal(r2.changed, true);
  assert.deepEqual(r2.plan.steps.map(s => s.status), ["done", "pending"]);
});
```

- [ ] **步骤 2：运行验证失败**

运行：`bun test src/core/plan-store.test.ts`
预期：FAIL，"Cannot find module './plan-store'"

- [ ] **步骤 3：实现纯函数**

在 `src/core/plan-store.ts` 实现上述导出（签名照测试，函数体自行实现；`id` 用 `crypto.randomUUID()`）。`applyParsedText` 的泛化卡判定沿用 `mergePlanK` 的「步数 === 1 且 current 步数 > 1」口径；同 effort 的实现参考旧 `mergePlanK`（plan-card.ts L16-22）。

- [ ] **步骤 4：运行验证通过**

运行：`bun test src/core/plan-store.test.ts && bun test src/core/plan-card.test.ts`
预期：PASS（plan-card.test.ts 已删两个函数的用例）

- [ ] **步骤 5：Commit**

```bash
git add src/core/plan-store.ts src/core/plan-store.test.ts src/core/plan-card.ts src/core/plan-card.test.ts
git commit -m "feat(plan): 结构化计划状态机纯函数，删猜测与补勾"
```

---

### 任务 2：持久化挂载（HistFile.plans + IO + /history）

**文件：**
- 修改：`src/core/history.ts`（`HistFile` 增加可选字段 `plans?: Plan[]`；新增导出 `readCurrentHist`/`writeCurrentHist`，写法照 appendHist L67-87 整文件写）
- 修改：`src/core/plan-store.ts`（追加 IO 函数）
- 修改：`src/routes/history.ts`（L42-64 响应增加 `plans` 字段）
- 测试：`src/core/plan-store.test.ts`（追加 IO 用例；bunfig preload 已提供临时数据目录）

- [ ] **步骤 1：编写失败的测试**

```ts
// 追加到 src/core/plan-store.test.ts
import { setPlan, updateStep, markAbortedPlan, getPlanState } from "./plan-store";

test("IO：setPlan → getPlanState round-trip", () => {
  const key = "t__role__1";
  setPlan(key, "重做计划卡", ["a", "b"]);
  const s = getPlanState(key);
  assert.equal(s.active!.title, "重做计划卡");
  assert.equal(s.history.length, 1);
});

test("IO：取代归档 + marker 行落盘", () => {
  const key = "t__role__2";
  setPlan(key, "第一版", ["a"]); updateStep(key, 1, "done");
  setPlan(key, "第二版", ["c"]);
  const s = getPlanState(key);
  assert.equal(s.active!.title, "第二版");
  assert.equal(s.history[0].status, "superseded");   // 旧计划 done 1 步后仍 active → superseded
  // 归档 marker：msgs 末尾存在 role==="plan" 的行，text 可 JSON 解析出 { planId, title, status, done, total, at }
});

test("IO：markAborted 持久化", () => {
  const key = "t__role__3";
  setPlan(key, "t", ["a"]); markAbortedPlan(key);
  assert.equal(getPlanState(key).active!.status, "aborted");
});

test("IO：旧文件无 plans 字段 → { active: null, history: [] }", () => { /* 用 appendHist 写一条普通消息后断言 */ });
```

- [ ] **步骤 2：运行验证失败**

运行：`bun test src/core/plan-store.test.ts`
预期：FAIL，导出不存在

- [ ] **步骤 3：实现 IO**

```ts
// history.ts 新增导出
export function readCurrentHist(key: string): { seq: number; file: HistFile } | null
export function writeCurrentHist(key: string, file: HistFile): void

// plan-store.ts 追加（内部用任务 1 纯函数 + readCurrentHist/writeCurrentHist）
export function getPlanState(key: string): { active: Plan | null; history: Plan[] }   // active = plans 中 status==="active" 的最后一条
export function setPlan(key: string, title: string, steps: string[]): Plan            // 旧 active → archiveForReplacement；归档时 appendHist(key,"plan",JSON.stringify({planId,title,status,done,total,at}))
export function updateStep(key: string, n: number, status: StepStatus): Plan | null   // 无 active 返回 null
export function markAbortedPlan(key: string): Plan | null
```

`routes/history.ts`：两个响应分支都加 `plans: getPlanState(key)`。

- [ ] **步骤 4：运行验证通过**

运行：`bun test src/core/plan-store.test.ts && bun run typecheck`
预期：PASS

- [ ] **步骤 5：Commit**

```bash
git add src/core/history.ts src/core/plan-store.ts src/core/plan-store.test.ts src/routes/history.ts
git commit -m "feat(plan): 计划持久化到 HistFile.plans，/history 返回 plans"
```

---

### 任务 3：set_plan / update_step 工具 + planHint 改写

**文件：**
- 创建：`src/core/plan-tools.ts`
- 修改：`src/core/agent.ts`（L433-439 `customTools` 数组追加 `...createPlanTools(key, emit)`；emit 获取方式参照 ask_user 工具在同处的接线）
- 修改：`src/routes/agent.ts`（L248-251 planHint 文案替换）
- 测试：`src/core/plan-tools.test.ts`

- [ ] **步骤 1：编写失败的测试**

```ts
// src/core/plan-tools.test.ts
import { createPlanTools } from "./plan-tools";
// io 注入：createPlanTools(key, emit, io?) 第三参默认为 plan-store 模块函数，测试传 stub

test("set_plan：调 io.setPlan 并 emit {type:'plan', plan}", async () => { /* captured emit 断言帧形状 */ });
test("update_step：正常流转 emit；越界 n → isError:true", async () => {});
test("参数缺失/类型错 → isError:true，不抛异常", async () => {});
test("工具元数据：name/label/description/parameters 形状照 ask-gate（required 齐全）", () => {});
```

- [ ] **步骤 2：运行验证失败**

运行：`bun test src/core/plan-tools.test.ts`
预期：FAIL，Cannot find module './plan-tools'

- [ ] **步骤 3：实现**

形状照抄 `createAskUserTool`（`src/core/ask-gate.ts` L37-63）：`{ name, label, description, parameters: { type: "object", properties, required }, async execute(id, params) }`，返回 `{ content: [{ type: "text", text }], details: {}, isError }`。

```ts
export function createPlanTools(key: string, emit: (frame: unknown) => void, io = defaultIO): PlanTool[]
// defaultIO = 任务 2 的 plan-store 模块导出 { getPlanState, setPlan, updateStep }；测试传 stub
// set_plan:    { title: string, steps: string[] (minItems 1) } 全 required
// update_step: { n: integer minimum 1, status: enum ["pending","doing","done","failed"] } 全 required
```

planHint 新文案（规格钉死，替换 routes/agent.ts L248-251）：

```
创建或更新任务计划时调用 set_plan 工具（标题 + 步骤文本数组）；某步开始、完成或失败时调用 update_step 上报该步真实状态（pending/doing/done/failed）。不要靠在正文重发 PLAN:/STEP 文本块来同步进度；正文中的计划文本仅作兜底解析。
```

- [ ] **步骤 4：运行验证通过**

运行：`bun test src/core/plan-tools.test.ts && bun run typecheck`
预期：PASS

- [ ] **步骤 5：Commit**

```bash
git add src/core/plan-tools.ts src/core/plan-tools.test.ts src/core/agent.ts src/routes/agent.ts
git commit -m "feat(plan): set_plan/update_step 模型工具与提示词改造"
```

---

### 任务 4：agent.ts 收尾与降级路径改造

**文件：**
- 修改：`src/core/agent.ts`（L488-548 区域；L68-69 re-export 删 `advancePlanK`/`seqAdvanceK`）
- 修改：`src/routes/agent.ts`（L225 删 `lastPlanOf.delete`）

**改动钉死：**
- message_end（现 L488-500）：改为 `const parsed = parsePlanText(text); const cur = getPlanState(key).active; const r = parsed && applyParsedText(cur, parsed, Date.now()); if (r?.changed) emit plan 帧`——payload 从 `{ lines }` 改为 `{ plan: r.plan }`
- 收尾分支（现 L536-544）：`if (!aborted)` 内**删除**强制全勾与旧 plan emit（L538-544 整段）；`aborted` 为真时**新增**：`const p = markAbortedPlan(key); if (p) emit { type: "plan", plan: p }`
- `plan-card.ts` 的 `lastPlanOf` 随任务 1 已删，此处清理残留引用

- [ ] **步骤 1：改 message_end 降级路径 + 删强制全勾 + abort 广播**
- [ ] **步骤 2：运行验证**

运行：`bun run typecheck && bun test && bash scripts/verify.sh`
预期：全绿（行为已由任务 1 的 applyParsedText/markAbortedPlan 测试钉住，此处只接线）

- [ ] **步骤 3：手动冒烟**

起 kernel，对一条会话发「做一个两步的小任务」，`GET /events` 观察：出现 `type:"plan"` 且 payload 含 `plan.steps[].status`；正文发 `PLAN: t / STEP 1 done` 触发降级帧；`POST /stop` 中止后出现 `plan.status === "aborted"` 帧。

- [ ] **步骤 4：Commit**

```bash
git add src/core/agent.ts src/routes/agent.ts src/core/plan-card.ts
git commit -m "refactor(plan): 删强制全勾与猜测推进，中止广播 aborted，降级接状态机"
```

---

### 任务 5：web planStore + useStream 清理

**文件：**
- 创建：`web/src/lib/planStore.ts`、`web/src/lib/planStore.test.ts`
- 修改：`web/src/components/chat/useStream.ts`（删 L34-35/L53/L61-73 planBuf 流式抽卡路径；L76-78 plan 帧改 `planStore.applyFrame(e.plan)`；L90-94 与 L120-125 删前端全勾——done 后保留 history 重载但不再 setPlan 补勾；`setPlan` 参数从 hook 签名移除，L22 deps 同步）
- 修改：`web/src/components/PlanCard.tsx`（`PlanStep` 类型改 `status: StepStatus` 模型并导出 `PlanView` 镜像类型；删 `mergePlan`/`seqAdvance`/`advancePlan`；保留 `extractPlanFromText`/`stripPlanFromText`/`planFromHistoryStream`/渲染函数）

- [ ] **步骤 1：编写失败的测试**

```ts
// web/src/lib/planStore.test.ts（bun:test，纯模块）
test("applyFrame：updatedAt 单调——旧帧丢弃、新帧替换", () => {
  applyFrame({ id: "p", title: "t", status: "active", createdAt: 1, updatedAt: 100, steps: [] });
  applyFrame({ id: "p", title: "t", status: "active", createdAt: 1, updatedAt: 50,  steps: [] }); // 旧帧
  assert.equal(getSnapshot().active!.updatedAt, 100);
});
test("switchTo：换线清空视图", () => {});
test("restoreFromHistory：plans.active 优先；无 plans 时最后一条 assistant 文本 extractPlanFromText fallback；有 plans 时不再文本解析", () => {});
test("跨回合存活：模块不存在 clearTurn/clearOnSend 类 API（API 面断言）", () => {});
```

- [ ] **步骤 2：运行验证失败**

运行：`bun test web/src/lib/planStore.test.ts`
预期：FAIL

- [ ] **步骤 3：实现 planStore**

```ts
// web/src/lib/planStore.ts —— Plan 类型镜像 kernel 字段
export function switchTo(key: string): void
export function applyFrame(plan: PlanView): void            // plan.updatedAt <= 当前 → 丢弃
export function restoreFromHistory(key: string, h: { plans?: { active: PlanView | null; history: PlanView[] }; msgs?: { role: string; who?: string; text: string }[] }): void
export function subscribe(fn: () => void): () => void
export function getSnapshot(): { key: string; active: PlanView | null; history: PlanView[] }
export function usePlan(): { key: string; active: PlanView | null; history: PlanView[] }  // useState + useEffect 订阅实现，不依赖 React 18 API
```

- [ ] **步骤 4：改造 useStream.ts 与 PlanCard.tsx 类型**

按文件清单执行删除/替换；`useStream` 不再持有任何 plan 解析逻辑。

- [ ] **步骤 5：运行验证通过**

运行：`bun test && bun run test:web && bun run typecheck`
预期：PASS（PlanCard.test.ts 中 merge/seq/advance 旧用例随步骤 4 删除）

- [ ] **步骤 6：Commit**

```bash
git add web/src/lib/planStore.ts web/src/lib/planStore.test.ts web/src/components/chat/useStream.ts web/src/components/PlanCard.tsx web/src/components/PlanCard.test.ts
git commit -m "feat(plan): web 共享 planStore，删前端解析与补勾"
```

---

### 任务 6：两页收敛接线 + marker 过滤 + PlanCard 状态适配

**文件：**
- 修改：`web/src/components/Chat.tsx`——L91 `setPlan(null)` → `planStore.switchTo(key)`；L122-123 → `planStore.restoreFromHistory(key, h)`；L269 删 `useState`；L300-305 轮询注释改为「活跃计划由 SSE 帧 + openConv 恢复，轮询不参与」；L318-322 useStream 调用移除 setPlan；**L368 send 时 `setPlan(null)` 删除（跨回合存活）**；L444 `plan={usePlan().active}`
- 修改：`web/src/components/ConvsPage.tsx`——L34/L87-91/L146/L227-231/L283/L288/L403 同款映射；L146/L288（删除会话/清空 seq++）→ `switchTo(当前key)` 保持视图一致
- 修改：`web/src/components/chat/MessageList.tsx`——msgs 映射处过滤 `role === "plan"` 的归档 marker 行（不渲染气泡）
- 修改：`web/src/components/PlanCard.tsx`——`stepState` 增加 `failed` 映射（复用现有 `.fail` 样式）；`planPhase` 改由 `steps[].status` 计算；pill 四态：`已完成`/`失败`/`已中断`/`计划`（doing 存在时显示进行中样式，Phase 1 不改布局）
- 删除：`web/src/components/queue-plan.test.ts`（源码字符串断言退役；新生命周期由 planStore.test.ts 行为测试 + 本任务接线 diff 审查覆盖）
- 测试：`web/src/components/PlanCard.test.ts`（更新）

- [ ] **步骤 1：更新 PlanCard.test.ts 为失败测试**

```ts
test("stepState：failed → failed；status 模型映射", () => {});
test("planPhase：按 status 计算 pct/allDone；aborted/superseded → 折叠灰态", () => {});
test("pill：completed→已完成 / failed→失败 / aborted→已中断 / 其余→计划或进行中", () => {});
```

- [ ] **步骤 2：运行验证失败**

运行：`bun test web/src/components/PlanCard.test.ts`
预期：FAIL

- [ ] **步骤 3：适配 PlanCard.tsx 状态模型**

- [ ] **步骤 4：两页接线替换 + MessageList marker 过滤**

按文件清单逐条执行；确认 `send()` 路径无任何清空 plan 的调用。

- [ ] **步骤 5：运行验证通过**

运行：`bun test && bun run test:web && bun run typecheck && bash scripts/verify.sh`
预期：全绿；`grep -n "setPlan(null)" web/src/components/Chat.tsx web/src/components/ConvsPage.tsx` 无结果

- [ ] **步骤 6：Commit**

```bash
git add -A web/src
git commit -m "refactor(plan): 两页收敛到 planStore，跨回合存活，marker 过滤，失败/中断状态"
```

---

### 任务 7：真机验收（规格 §2 Gate）

无新代码；跑通即达标，发现问题按最小修复处理并补测试。

- [ ] **步骤 1：工具制计划全链路**——真实对话让模型 set_plan + update_step：卡实时反映每步状态，无自动补勾
- [ ] **步骤 2：中止诚实**——两步进行中 `POST /stop`：卡显示「已中断」，已完成步骤保留；前端 done 后不再全勾
- [ ] **步骤 3：重启恢复**——重启 kernel/刷新页面，重开会话：活跃计划与归档历史完整恢复
- [ ] **步骤 4：降级与存量**——老会话（纯文本计划）打开仍有卡（fallback）；新对话模型不调工具只发 PLAN 文本 → 降级卡出现且不假勾
- [ ] **步骤 5：Commit（如有小修）+ 汇报 Gate 三项结果**（中断 100% / 恢复 100% / 进度真实性待抽检）
