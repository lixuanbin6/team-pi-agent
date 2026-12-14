# 统一提问与云效授权（一次确认，只做约定的事）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。
>
> **授权边界：** 用户仅批准分阶段规划，未批准开发或上线。动工前必须另行获得用户对阶段一的明确批准（规格同属"评审稿，不代表已上线"）。

**目标：** 把现有一次性提问（`ask-gate.ts` 90 秒内存等待）升级为可恢复的决策请求：授权只绑定逐项清单，中断后可核实已做事项并从未完成项继续，重启不重发。

**架构：** 新增决策域模块（账号编号、记录存储、独占锁、范围校验、暂停恢复），全部落在 `src/core/decision-*.ts`；复用现有登录（`auth.ts`）、文件落盘惯例（tmp+rename 原子替换）与路径真相源（`paths.ts`）。阶段一只做机制与验证，不接云效写入、不接企微、不做网页卡片 UI（属阶段二至四）。状态镜像 `yunxiao-sync.ts` 不改、保持独立，不是决策记录写入者。任务 4（范围授权）与任务 5（中断恢复）是本阶段验证重点。

**技术栈：** Bun + TypeScript、`bun test`、JSON 文件原子替换、不新增依赖。

**规格：** `docs/superpowers/specs/2026-12-14-user-decisions-design.md`（执行者两份都读）

## 全局约束

- 复用现有登录；账号用稳定编号，不能用可变姓名；换名不换号，删除重建不得继承。
- 批准名单默认空；未配置或匿名禁止批准；名单变化不能转移旧批准。
- 每工作区仅一个决策写入服务；未取得锁、共享网络盘或多机部署不启用；状态镜像不是决策记录写入者。
- 先保存再展示；保存失败不回成功、不执行；答案与恢复标记经原子替换一并保存。
- 操作待确认期限 48 小时（`48 * 3600_000`）；已批准后最多 30 分钟（`30 * 60_000`）且完成即失效；过期需新请求；收起不延长。
- 回答只提供信息，任何字句都不签发授权；仅允许匹配该清单的操作。
- 首个合法提交胜出；重复提交同一答案返回原结果；冲突显示已处理。
- 先持久记录该项已领取，再发起；已领取视为在途。
- 重启不重发；普通回答不可重放写操作；缺上下文、依赖或版本不符时暂停转人工。
- 期限逐次按服务时间核对，不信任本地时钟单调。
- 日志不记录凭证、完整自由文本或敏感描述。
- 决策模块不得有模块级内存状态，全部状态落 `TEAM_PI_DECISION_DIR`；测试在 `beforeEach` 把它指向 `mkdtempSync(join(tmpdir(), "dec-"))`，绝不写真实 `WF_ROOT`。
- 不新增 npm 依赖；测试命令一律 `bun test <file>`。

## 审查重点

规格隐含、最可能伤到使用者的输入类别（已按条钉进对应任务的失败测试）：

1. 回答或普通聊天文本含"确认创建/批准"字样 → 不得签发授权，授权仅来自显式批准动作（任务 4）。
2. 服务时钟回拨或跳变 → 逐次按服务时间核对期限，回拨不得复活或延长已过期授权（任务 4）。
3. 记录文件写入中断留下半截 JSON → 按无记录处理转人工/待核实，不得崩溃或按同名猜测（任务 2）。
4. 两端并发提交不同答案 → 首个合法提交胜出，后者收到"已处理"，不覆盖（任务 2）。
5. 删除重建的账号拿旧编号请求恢复 → 归属核验失败转人工，绝不续用旧批准（任务 1、5）。

## 文件职责

| 文件 | 动作 | 职责 |
|---|---|---|
| `src/core/paths.ts` | 修改（+1 行） | 追加 `DECISION_DIR`，决策域唯一路径来源 |
| `src/core/decision-accounts.ts` | 创建 | 账号↔不可变编号映射、批准名单 |
| `src/core/decision-store.ts` | 创建 | 决策记录落盘、原子提交、编号序列、服务时钟 |
| `src/core/decision-lock.ts` | 创建 | 每工作区独占写入锁、写入前统一检查 |
| `src/core/decision-authz.ts` | 创建 | 显式批准签发、清单匹配与有效期校验（纯判定） |
| `src/core/decision-resume.ts` | 创建 | 暂停、唯一领取恢复、重启扫描 |
| `src/core/ask-gate.ts` | 修改（+1 导出） | `pauseAsksOf`：清理某会话 pending ask 并释放等待 |
| `src/core/decision-phase1.integration.test.ts` | 创建 | 阶段一三条通过条件的端到端验收 |

每个 decision 模块配同名 `.test.ts`。存储布局：记录 `DECISION_DIR()/records/<id>.json`；编号序列 `id-seq.json`；账号 `accounts.json`；名单 `allowlist/<workspace>.json`；锁 `locks/<workspace>.lock`（JSON：host、pid、token、holder、at）。所有写入 tmp+rename 原子替换。

## 接口（已定签名，实现者不得改名）

```ts
// paths.ts（+1 行）
export const DECISION_DIR = () => process.env.TEAM_PI_DECISION_DIR ?? join(WF_ROOT, "decisions");

// decision-accounts.ts
assignAccountId(operator: string): string                    // 幂等，"da-" 前缀
rebindOperator(oldName: string, newName: string): boolean    // 换名不换号
removeAccount(operator: string): void                        // 删除重建不得继承
accountIdOf(operator: string): string | null
canApprove(workspace: string, accountId: string): boolean    // 名单默认空 → false
setApproveAllowlist(workspace: string, accountIds: string[]): void

// decision-store.ts
serviceNow(): number
setClock(fn: () => number): void                             // 仅测试注入
type DecisionItemStatus = "pending" | "claimed" | "done" | "failed" | "verify" | "skipped";
interface DecisionItem { itemId: string; kind: string; title: string;
  payload: Record<string, unknown>; status: DecisionItemStatus; externalRef?: string }
interface DecisionRecord {
  id: string; planVersion: number; workspace: string; accountId: string;
  origin: { task: string; session: string; step: string };
  source: "web" | "desktop" | "wecom" | "scheduler";
  deadlineAt: number;
  answers: { by: string; at: number; values: Record<string, string> } | null;
  approval: { by: string; at: number; itemIds: string[]; expiresAt: number } | null;
  items: DecisionItem[];                                     // 创建后冻结，仅 status/externalRef 可经 setItemStatus 变更
  resumeFlag: "none" | "paused" | "claimed" | "manual";
}
createDecisionRecord(input: Omit<DecisionRecord, "id" | "answers" | "approval" | "resumeFlag">): DecisionRecord
  // id "dc-" 前缀，取自 id-seq.json 持久序列，唯一且不复用；序号自增不做 CAS（同工作区由独占锁串行）；传入的 id 字段被忽略
loadDecisionRecord(id: string): DecisionRecord | null        // 文件缺失或半截 JSON → null，不抛错
submitAnswers(id: string, by: string, values: Record<string, string>):
  { ok: true } | { ok: false; reason: "answered" | "expired" | "not-found" }
  // 原子替换一并写 answers 与恢复标记；服务时间晚于 deadlineAt → "expired"；同值重复提交 → { ok: true }
setApproval(id: string, approval: DecisionRecord["approval"]): boolean
setItemStatus(id: string, itemId: string, status: DecisionItemStatus, externalRef?: string): boolean
setResumeFlag(id: string, flag: DecisionRecord["resumeFlag"]): boolean

// decision-lock.ts
acquireDecisionLock(workspace: string):
  { ok: true; token: string } | { ok: false; reason: "held" | "multi-host"; holder: string }
  // 锁文件 host ≠ os.hostname() → "multi-host"；pid 已死 → 视为遗留锁可领取；否则 "held"
releaseDecisionLock(workspace: string, token: string): void  // token 不匹配不动
assertWriter(workspace: string, token: string): void         // 非当前持锁者 throw（实际写入前统一检查）

// decision-authz.ts（纯判定；变更经 decision-store 落盘）
approveItems(id: string, by: string, itemIds: string[], now: number): boolean
  // 仅此显式动作签发授权；expiresAt = now + 30 * 60_000
checkActionAllowed(record: DecisionRecord, itemId: string, action: { kind: string }):
  { allowed: true } | { allowed: false;
    reason: "no-approval" | "not-in-list" | "grant-expired" | "grant-consumed" | "clock-invalid" }
  // 顺序：无 approval → no-approval；item 不在 approval.itemIds 或 kind 不符 → not-in-list；
  // serviceNow() < approval.at → clock-invalid；serviceNow() > expiresAt → grant-expired；
  // 全部 item ∈ {done, skipped} → grant-consumed（完成即失效）

// decision-resume.ts
pauseForDecision(sessionKey: string, recordId: string): void
  // pauseAsksOf(sessionKey, 暂停提示) + setResumeFlag(recordId, "paused")
claimResume(recordId: string, origin: DecisionRecord["origin"], accountId: string):
  { ok: true; answers: Record<string, string>; items: DecisionItem[] }
  | { ok: false; reason: "claim" | "mismatch" | "manual" | "account" | "expired" | "not-found" }
  // 先 setResumeFlag "claimed" 再返回（先持久领取）；origin 三元组逐项比对；record.accountId ≠ accountId → "account"
  // 返回体仅已保存回答与逐项进度，不含任何授权或执行指令（普通回答不可重放写操作）
scanUnfinished(currentPlanVersion?: number): { manual: string[]; paused: string[] }  // 勘误 2026-12-14：落地字段为 paused（可领取即恢复），原稿 resumable
  // 只读+标记，零执行调用；record.planVersion ≠ currentPlanVersion（或缺 origin 上下文）→ manual；缺省参数视为全部匹配

// ask-gate.ts（+1 导出）
export const pauseAsksOf = (sessionKey: string, text: string): number
  // 清该会话全部 timer、resolve 为 text、从 pendingAsks 删除；返回清理条数
```

---

## 阶段一任务（责任人：平台负责人 · 合计 2–4 人日）

### 任务 1：账号稳定编号与批准名单（0.5 人日）

**文件：**
- 修改：`src/core/paths.ts`（追加 `DECISION_DIR` 一行）
- 创建：`src/core/decision-accounts.ts`
- 测试：`src/core/decision-accounts.test.ts`

**对应规格：** "为旧账号一次性分配不可变编号……换名不换号，删除重建不得继承"；"新增工作区允许批准的账号名单，默认空"。

- [ ] **步骤 1：编写失败的测试**

```ts
import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignAccountId, rebindOperator, removeAccount, accountIdOf, canApprove, setApproveAllowlist } from "./decision-accounts";

beforeEach(() => { process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-")); });

test("首次分配返回不可变编号，重复分配幂等", () => {
  const a = assignAccountId("alex");
  expect(a).toMatch(/^da-/);
  expect(assignAccountId("alex")).toBe(a);
});
test("换名不换号", () => {
  const a = assignAccountId("alex");
  expect(rebindOperator("alex", "alex2")).toBe(true);
  expect(accountIdOf("alex2")).toBe(a);
  expect(accountIdOf("alex")).toBeNull();
});
test("删除重建不得继承，编号不复用", () => {
  const a = assignAccountId("alex");
  removeAccount("alex");
  expect(assignAccountId("alex")).not.toBe(a);
});
test("批准名单默认空 → 禁止批准；显式配置后放行", () => {
  const a = assignAccountId("alex");
  expect(canApprove("projA", a)).toBe(false);
  setApproveAllowlist("projA", [a]);
  expect(canApprove("projA", a)).toBe(true);
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`bun test src/core/decision-accounts.test.ts`
预期：FAIL，"Cannot find module './decision-accounts'"

- [ ] **步骤 3：按接口节在 `decision-accounts.ts` 实现六个函数**

映射落 `accounts.json`；编号 `"da-" + serviceNow().toString(36) + 随机段`；名单读写 `allowlist/<workspace>.json`，默认空文件视为空名单。

- [ ] **步骤 4：运行测试验证通过**

运行：`bun test src/core/decision-accounts.test.ts` 预期：PASS 4/4

- [ ] **步骤 5：Commit**

```bash
git add src/core/paths.ts src/core/decision-accounts.ts src/core/decision-accounts.test.ts
git commit -m "feat(decision): 账号稳定编号与批准名单"
```

**验收：** 四条用例全绿；`WF_ROOT` 下无新文件产生（测试全走临时目录）。

### 任务 2：决策记录存储（1 人日）

**文件：**
- 创建：`src/core/decision-store.ts`
- 测试：`src/core/decision-store.test.ts`

**对应规格：** "先保存再展示……通过原子替换一并保存答案与恢复标记"；"首个合法提交胜出，重复提交同一答案返回原结果"；"编号在绑定身份下唯一且不复用"。

- [ ] **步骤 1：编写失败的测试**

```ts
import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDecisionRecord, loadDecisionRecord, submitAnswers, setItemStatus, serviceNow } from "./decision-store";
import { DECISION_DIR } from "./paths";

beforeEach(() => { process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-")); });
const minInput = () => ({
  planVersion: 3, workspace: "projA", accountId: "da-1",
  origin: { task: "T1", session: "s1", step: "create" }, source: "web" as const,
  deadlineAt: serviceNow() + 48 * 3600_000,
  items: [{ itemId: "i1", kind: "yunxiao.create", title: "父任务", payload: {}, status: "pending" as const }],
});
```

```ts
test("创建-读取往返，id 唯一且不复用", () => {
  const r1 = createDecisionRecord(minInput());
  const r2 = createDecisionRecord(minInput());
  expect(r2.id).not.toBe(r1.id);
  expect(loadDecisionRecord(r1.id)?.items).toHaveLength(1);
});
test("首个合法提交胜出；同值重复提交返回原结果；异值被拒 answered", () => {
  const r = createDecisionRecord(minInput());
  expect(submitAnswers(r.id, "da-1", { q1: "A" })).toEqual({ ok: true });
  expect(submitAnswers(r.id, "da-1", { q1: "A" })).toEqual({ ok: true });
  expect(submitAnswers(r.id, "da-2", { q1: "B" })).toEqual({ ok: false, reason: "answered" });
});
test("超过 deadlineAt 提交 → expired", () => {
  const r = createDecisionRecord({ ...minInput(), deadlineAt: serviceNow() - 1 });
  expect(submitAnswers(r.id, "da-1", { q1: "A" })).toEqual({ ok: false, reason: "expired" });
});
test("半截 JSON（写入中断）→ loadDecisionRecord 返回 null，不抛错", () => {
  mkdirSync(join(DECISION_DIR(), "records"), { recursive: true });
  writeFileSync(join(DECISION_DIR(), "records", "dc-x.json"), '{"id":"dc-x","ite');
  expect(loadDecisionRecord("dc-x")).toBeNull();
});
test("setItemStatus 只改状态与 externalRef，明细其余字段冻结", () => {
  const r = createDecisionRecord(minInput());
  expect(setItemStatus(r.id, "i1", "done", "yx-1")).toBe(true);
  expect(setItemStatus(r.id, "nope", "done")).toBe(false);
  const got = loadDecisionRecord(r.id)!.items[0];
  expect(got).toMatchObject({ status: "done", externalRef: "yx-1", title: "父任务" });
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`bun test src/core/decision-store.test.ts` 预期：FAIL，模块不存在

- [ ] **步骤 3：按接口节实现存储**

记录文件 `records/<id>.json`；所有变更读改写后 tmp+rename 原子替换；`serviceNow`/`setClock` 放本模块；id 序列持久在 `id-seq.json`。

- [ ] **步骤 4：运行测试验证通过**

运行：`bun test src/core/decision-store.test.ts` 预期：PASS 5/5

- [ ] **步骤 5：Commit**

```bash
git add src/core/decision-store.ts src/core/decision-store.test.ts
git commit -m "feat(decision): 决策记录存储与原子提交"
```

**验收：** 五条用例全绿；损坏文件路径不抛错；重复提交不产生第二条 answers。

### 任务 3：工作区独占写入锁（0.5 人日）

**文件：**
- 创建：`src/core/decision-lock.ts`
- 测试：`src/core/decision-lock.test.ts`

**对应规格：** "首版只支持同一台机器上每工作区一个决策写入服务……未取得锁、共享网络盘或多机部署不启用"；"统一检查放在实际写入前"。

- [ ] **步骤 1：编写失败的测试**

```ts
import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { acquireDecisionLock, releaseDecisionLock, assertWriter } from "./decision-lock";
import { DECISION_DIR } from "./paths";

beforeEach(() => { process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-")); });

test("第一个服务获取成功；第二个同工作区被拒并显示持有者", () => {
  const l1 = acquireDecisionLock("projA");
  expect(l1.ok).toBe(true);
  const l2 = acquireDecisionLock("projA");
  expect(l2.ok).toBe(false);
  if (!l2.ok) expect(l2.reason).toBe("held");
});
test("释放后可重新获取", () => {
  const l1 = acquireDecisionLock("projA");
  if (l1.ok) releaseDecisionLock("projA", l1.token);
  expect(acquireDecisionLock("projA").ok).toBe(true);
});
test("锁文件指向已死进程 → 视为遗留锁可领取（重启恢复）", () => {
  mkdirSync(join(DECISION_DIR(), "locks"), { recursive: true });
  writeFileSync(join(DECISION_DIR(), "locks", "projA.lock"),
    JSON.stringify({ host: hostname(), pid: 99999999, token: "t-old", holder: "old", at: 0 }));
  expect(acquireDecisionLock("projA").ok).toBe(true);
});
test("hostname 不同（多机/共享盘）→ 拒绝 multi-host", () => {
  mkdirSync(join(DECISION_DIR(), "locks"), { recursive: true });
  writeFileSync(join(DECISION_DIR(), "locks", "projB.lock"),
    JSON.stringify({ host: "other-host", pid: process.pid, token: "t", holder: "other", at: 0 }));
  const l = acquireDecisionLock("projB");
  expect(l).toMatchObject({ ok: false, reason: "multi-host" });
});
test("assertWriter：非当前持锁者即抛错", () => {
  expect(() => assertWriter("projC", "bad-token")).toThrow();
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`bun test src/core/decision-lock.test.ts` 预期：FAIL，模块不存在

- [ ] **步骤 3：按接口节实现锁**

锁文件 `locks/<workspace>.lock`；存活检测 `process.kill(pid, 0)`（ESRCH 即死）；host 比对 `os.hostname()`；`assertWriter` 校验锁存在、token 匹配、pid 存活、host 一致，任一不满足 throw。

- [ ] **步骤 4：运行测试验证通过**

运行：`bun test src/core/decision-lock.test.ts` 预期：PASS 5/5

- [ ] **步骤 5：Commit**

```bash
git add src/core/decision-lock.ts src/core/decision-lock.test.ts
git commit -m "feat(decision): 工作区独占写入锁"
```

**验收：** 五条用例全绿；同工作区两个"服务"进程语义下恰好一个可写。

### 任务 4：授权范围校验（0.5 人日）【验证重点：范围授权】

**文件：**
- 创建：`src/core/decision-authz.ts`
- 测试：`src/core/decision-authz.test.ts`

**对应规格：** "回答只提供信息，任何字句都不签发授权"；"仅允许匹配该清单的操作"；"已批准后最多30分钟且完成即失效"；"逐次核对服务时间"。

- [ ] **步骤 1：编写失败的测试**

```ts
import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDecisionRecord, loadDecisionRecord, submitAnswers, setItemStatus, setClock, serviceNow } from "./decision-store";
import { approveItems, checkActionAllowed } from "./decision-authz";

beforeEach(() => {
  process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-"));
  setClock(() => Date.now());
});
const rec = () => createDecisionRecord({ /* 同任务 2 的 minInput */ });

test("清单内 + 已批准 + 未过期 → allowed", () => {
  const r = rec();
  expect(approveItems(r.id, "da-1", ["i1"], serviceNow())).toBe(true);
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" })).toEqual({ allowed: true });
});
test("清单外动作 → not-in-list", () => {
  const r = rec();
  approveItems(r.id, "da-1", ["i1"], serviceNow());
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.delete" }))
    .toEqual({ allowed: false, reason: "not-in-list" });
});
test("仅回答文本含“确认创建”，无批准动作 → no-approval", () => {
  const r = rec();
  submitAnswers(r.id, "da-1", { q1: "确认创建" });
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
    .toEqual({ allowed: false, reason: "no-approval" });
});
test("否定回答不产生批准 → no-approval", () => {
  const r = rec();
  submitAnswers(r.id, "da-1", { q1: "不创建" });
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
    .toEqual({ allowed: false, reason: "no-approval" });
});
test("批准后超过 30 分钟 → grant-expired", () => {
  const r = rec();
  approveItems(r.id, "da-1", ["i1"], 0);
  setClock(() => 31 * 60_000);
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
    .toEqual({ allowed: false, reason: "grant-expired" });
});
test("全部终态 → grant-consumed（完成即失效）", () => {
  const r = rec();
  approveItems(r.id, "da-1", ["i1"], serviceNow());
  setItemStatus(r.id, "i1", "done");
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
    .toEqual({ allowed: false, reason: "grant-consumed" });
});
test("时钟回拨（now < 批准时刻）→ clock-invalid，不复活授权", () => {
  const r = rec();
  approveItems(r.id, "da-1", ["i1"], 10_000);
  setClock(() => 5_000);
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
    .toEqual({ allowed: false, reason: "clock-invalid" });
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`bun test src/core/decision-authz.test.ts` 预期：FAIL，模块不存在

- [ ] **步骤 3：按接口节实现两个函数**

`approveItems` 经 `decision-store` 的 `setApproval` 落盘后返回 true；`checkActionAllowed` 按接口注释里的判定顺序短路返回。函数体不含 IO 之外的副作用。

- [ ] **步骤 4：运行测试验证通过**

运行：`bun test src/core/decision-authz.test.ts` 预期：PASS 7/7

- [ ] **步骤 5：Commit**

```bash
git add src/core/decision-authz.ts src/core/decision-authz.test.ts
git commit -m "feat(decision): 授权范围校验"
```

**验收：** 七条用例全绿；回答文本无论如何措辞都无法绕过 `no-approval`。

### 任务 5：暂停恢复与重启扫描（1 人日）【验证重点：中断恢复】

**文件：**
- 修改：`src/core/ask-gate.ts`（追加 `pauseAsksOf` 导出）
- 创建：`src/core/decision-resume.ts`
- 测试：`src/core/decision-resume.test.ts`

**对应规格：** "原等待结束后……暂停当前步骤并释放运行资源"；"恢复由唯一领取者按原任务、原角色和步骤处理"；"重启扫描未完成记录，缺上下文、依赖或版本不符时暂停，提示人工接手"；"重启不重发；普通回答不可重放写操作"。

- [ ] **步骤 1：编写失败的测试**

```ts
import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pendingAsks } from "./ask-gate";
import { createDecisionRecord, loadDecisionRecord, submitAnswers, serviceNow } from "./decision-store";
import { assignAccountId, removeAccount } from "./decision-accounts";
import { pauseForDecision, claimResume, scanUnfinished } from "./decision-resume";

beforeEach(() => { process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-")); pendingAsks.clear(); });
const rec = () => createDecisionRecord({ /* 同任务 2 的 minInput */ });

test("pauseAsksOf 清表并 resolve 暂停提示；pauseForDecision 置 paused", () => {
  const r = rec();
  let got = "";
  const timer = setTimeout(() => {}, 60_000);
  pendingAsks.set("ask-1", { key: "s1", question: "q", resolve: (v: string) => { got = v; }, timer });
  pauseForDecision("s1", r.id);
  expect(pendingAsks.has("ask-1")).toBe(false);
  expect(got).toContain("暂停");
  expect(loadDecisionRecord(r.id)?.resumeFlag).toBe("paused");
});
test("原任务/会话/步骤匹配才可领取；不匹配 → mismatch；二次领取 → claim", () => {
  const r = rec();
  submitAnswers(r.id, "da-1", { q1: "A" });
  expect(claimResume(r.id, { task: "T9", session: "s1", step: "create" }, "da-1")).toMatchObject({ ok: false, reason: "mismatch" });
  const ok = claimResume(r.id, { task: "T1", session: "s1", step: "create" }, "da-1");
  expect(ok.ok).toBe(true);
  expect(claimResume(r.id, { task: "T1", session: "s1", step: "create" }, "da-1")).toMatchObject({ ok: false, reason: "claim" });
});
test("返回体仅 answers 与 items 进度，不含授权/执行指令", () => {
  const r = rec();
  submitAnswers(r.id, "da-1", { q1: "A" });
  const got = claimResume(r.id, { task: "T1", session: "s1", step: "create" }, "da-1");
  expect(got.ok).toBe(true);
  if (got.ok) expect(Object.keys(got).sort()).toEqual(["answers", "items", "ok"]);
});
test("删除重建账号（新编号）领取旧记录 → account，绝不续用旧批准", () => {
  const old = assignAccountId("alex");
  const r = createDecisionRecord({ ...rec(), accountId: old });
  submitAnswers(r.id, old, { q1: "A" });
  removeAccount("alex");
  expect(claimResume(r.id, { task: "T1", session: "s1", step: "create" }, assignAccountId("alex")))
    .toMatchObject({ ok: false, reason: "account" });
});
test("重启扫描：只读+标记，零执行调用；版本不符 → manual", () => {
  const r = createDecisionRecord({ ...rec(), planVersion: 2 });   // 与当前方案版本 3 不符
  const before = loadDecisionRecord(r.id)!.items.map((i) => i.status);
  const out = scanUnfinished(3);
  expect(out.manual).toContain(r.id);
  expect(loadDecisionRecord(r.id)!.items.map((i) => i.status)).toEqual(before);  // 未发生任何写操作
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`bun test src/core/decision-resume.test.ts` 预期：FAIL，`pauseAsksOf`、`decision-resume` 不存在

- [ ] **步骤 3：按接口节实现**

`ask-gate.ts` 追加 `pauseAsksOf`（遍历 `pendingAsks`，匹配 key 即 clearTimeout + resolve(text) + delete）；`decision-resume.ts` 按"先持久领取"顺序实现 `claimResume`，`scanUnfinished` 遍历 `records/` 目录只做读取与 `setResumeFlag`。

- [ ] **步骤 4：运行测试验证通过**

运行：`bun test src/core/decision-resume.test.ts src/core/ask-gate.test.ts` 预期：PASS（新用例全绿，ask-gate 既有用例不回归）

- [ ] **步骤 5：Commit**

```bash
git add src/core/ask-gate.ts src/core/decision-resume.ts src/core/decision-resume.test.ts
git commit -m "feat(decision): 暂停恢复与重启扫描"
```

**验收：** 五条用例全绿；暂停后无遗留 timer（进程可自然退出）；恢复路径全程零写操作调用。

### 任务 6：阶段一端到端验收（0.5 人日）

**文件：**
- 创建：`src/core/decision-phase1.integration.test.ts`

**对应规格：** 阶段一通过条件原文——"同名重建不继承、第二个服务不能写、重启不重发"。

- [ ] **步骤 1：编写三条通过条件的集成测试**

文件内定义与任务 2 相同的 `minInput()` 辅助和相同的 `beforeEach` 临时目录隔离，导入各 decision 模块；三模块全部无内存状态（见全局约束），进程内即等价于"重启"。

```ts
test("通过条件1：同名重建不继承，旧记录不可被新编号续用", () => {
  const a = assignAccountId("alex");
  removeAccount("alex");
  const b = assignAccountId("alex");
  expect(b).not.toBe(a);
  const r = rec(); submitAnswers(r.id, a, { q1: "A" });
  expect(claimResume(r.id, { task: "T1", session: "s1", step: "create" }, b)).toMatchObject({ ok: false, reason: "account" });
});
test("通过条件2：第二个服务不能写", () => {
  const l1 = acquireDecisionLock("projA");
  expect(acquireDecisionLock("projA").ok).toBe(false);
  expect(() => assertWriter("projA", "second-service-token")).toThrow();   // 被拒服务写入前检查失败
});
test("通过条件3：重启不重发", () => {
  const r = rec(); approveItems(r.id, "da-1", ["i1"], serviceNow());
  const out = scanUnfinished();                                            // 等价重启后扫描
  expect(out.paused).toContain(r.id); // 勘误：落地字段 paused
  expect(loadDecisionRecord(r.id)!.items.every((i) => i.status === "pending")).toBe(true);  // 零重放
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`bun test src/core/decision-phase1.integration.test.ts` 预期：若有任一上游接口缺口则 FAIL（此测试应可直接通过，失败即上游 bug）

- [ ] **步骤 3：运行验证通过**

运行：`bun test src/core/decision-phase1.integration.test.ts` 预期：PASS 3/3

- [ ] **步骤 4：全量回归**

运行：`bun test src/core/decision-accounts.test.ts src/core/decision-store.test.ts src/core/decision-lock.test.ts src/core/decision-authz.test.ts src/core/decision-resume.test.ts src/core/decision-phase1.integration.test.ts src/core/ask-gate.test.ts`
预期：全部 PASS

- [ ] **步骤 5：Commit**

```bash
git add src/core/decision-phase1.integration.test.ts
git commit -m "test(decision): 阶段一通过条件集成验收"
```

**验收（= 阶段一退出条件）：** 三条通过条件全绿；全量回归无回归；`bun run typecheck` 通过。

---

## 阶段二至四（本轮只立概要；阶段一试点退出后按 writing-plans 技能另出各阶段详细计划）

| 阶段 | 内容（规格摘要） | 责任人 | 估算 | 通过条件（规格原文） |
|---|---|---|---|---|
| 二 | 保存、恢复与网页/桌面提问：统一保存字段全集、待确认列表、两卡并发、刷新重连恢复、十种状态区分 | 平台负责人、前端负责人 | 3–5 人日 | 两端同一列表，刷新、重启、两卡并发均不丢，取消不继续 |
| 三 | 云效范围验证和旧入口退出：服务端冻结清单、逐项串行与待核实、旧窗口作废、状态镜像隔离核验 | 云效接入负责人 | 3–5 人日 | 一个批次一次确认；另一个任务、否定句、旧入口、改方案均不能借权 |
| 四 | 企微绑定、定时暂停、跨端验证 | 渠道负责人、质量负责人 | 3–5 人日 | 跨端抢答只接受一次；冒名、过期、重复消息不写；断线后核实再恢复 |

首版整体 11–19 人日，未计外部接口变更；以上均为规格中"非排期承诺"的估算。

## 责任与时间（阶段一明细）

| 任务 | 责任人 | 估算 |
|---|---|---|
| 1 账号稳定编号与批准名单 | 平台负责人 | 0.5 人日 |
| 2 决策记录存储 | 平台负责人 | 1 人日 |
| 3 工作区独占写入锁 | 平台负责人 | 0.5 人日 |
| 4 授权范围校验【验证重点】 | 平台负责人 | 0.5 人日 |
| 5 暂停恢复与重启扫描【验证重点】 | 平台负责人 | 1 人日 |
| 6 端到端验收 | 平台负责人 | 0.5 人日 |

合计 4 人日，落在规格阶段一"2–4 人日"区间上限；单人串行，任务 4、5 依赖 1–3 的地基。

## 试点退出标准

**进入试点前置（全满足才可申请试点）：**
- [ ] 任务 6 三条通过条件集成测试全绿，全量回归无回归
- [ ] 产品负责人首周组织 ≥5 次真实任务走查或等效行为证据，覆盖跨端、错答和中断，记录确认次数、理解错误和重复写入
- [ ] 用户能从摘要说清授权范围；不能则先修摘要再试点

**试点首两周每日核查目标（规格原文）：**
- [ ] 受控路径越权和重复写入均为 0
- [ ] 未变更且有效的批次只确认一次
- [ ] 恢复演练全部通过

**持续记录与复盘：** 样本数、待核实数、人工接手率逐日记；30 天复盘。

**停写规则：** 任一越权、重写或记录丢失，平台负责人立即停写，保留核对与只读能力，不恢复旧窗口。
