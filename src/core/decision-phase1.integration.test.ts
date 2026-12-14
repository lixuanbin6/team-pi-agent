// decision-phase1.integration.test.ts — 阶段一端到端验收（统一决策阶段一·任务 6）
//
// 简报三条通过条件逐字保留（阶段一退出条件原文：同名重建不继承、第二个服务不能写、
// 重启不重发）；另按控制者裁决增补三条集成增强（双路径先后提交首提交胜出、同值重复
// 提交去重、assertWriter 闸门串联），属验收只增不减，提交信息不变。
//
// 三条通过条件跨六个模块（accounts/store/lock/authz/resume/paths）串联；决策域模块
// 无模块级决策内存状态（decision-store 的 setClock 仅测试时钟注入，进程内即等价
// "重启"）；beforeEach 与任务 2 逐字相同：TEAM_PI_DECISION_DIR 指向 mkdtempSync
// 临时目录，绝不写真实 WF_ROOT。
//
// 与简报的两处对齐说明（均非上游 bug，以落地接口为准，只读使用）：
// ① 简报通过条件3写 out.resumable，任务 5 落地的 ScanResult 字段名为 paused（语义
//    相同：本轮置为 paused、可被 claimResume 领取即"可恢复"），按落地接口取 out.paused；
// ② 简报通过条件3硬编码 by="da-1"（同 decision-authz.test.ts 既有惯例），approveItems
//    按任务 4 控制者裁决签发前核验存活账号与批准名单，故用例内种子化 alice↔da-1 并入
//    projA 名单——否则批准不落盘，用例将退化为空洞通过。
import { test, expect, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDecisionRecord, loadDecisionRecord, submitAnswers, setClock, serviceNow } from "./decision-store";
import { assignAccountId, removeAccount, setApproveAllowlist } from "./decision-accounts";
import { acquireDecisionLock, assertWriter } from "./decision-lock";
import { approveItems } from "./decision-authz";
import { claimResume, scanUnfinished } from "./decision-resume";
import { DECISION_DIR } from "./paths";

beforeEach(() => { process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-")); });
const minInput = () => ({
  planVersion: 3, workspace: "projA", accountId: "da-1",
  origin: { task: "T1", session: "s1", step: "create" }, source: "web" as const,
  deadlineAt: serviceNow() + 48 * 3600_000,
  items: [{ itemId: "i1", kind: "yunxiao.create", title: "父任务", payload: {}, status: "pending" as const }],
});
const rec = () => createDecisionRecord(minInput()); // 同任务 5 的 rec（minInput 薄封装）

// ---------- 简报三条通过条件（阶段一退出条件原文） ----------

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
  expect(l1.ok).toBe(true); // 首个服务取得锁（只增强简报：前置成立才有后续被拒的意义）
  expect(acquireDecisionLock("projA").ok).toBe(false);
  expect(() => assertWriter("projA", "second-service-token")).toThrow(); // 被拒服务写入前检查失败
});
test("通过条件3：重启不重发", () => {
  mkdirSync(DECISION_DIR(), { recursive: true });
  writeFileSync(join(DECISION_DIR(), "accounts.json"), JSON.stringify({ alice: { id: "da-1", createdAt: 0 } }));
  setApproveAllowlist("projA", ["da-1"]); // 简报硬编码 by="da-1"，须让该编号真实存活并入名单（见文件头说明②）
  const r = rec();
  expect(approveItems(r.id, "da-1", ["i1"], serviceNow())).toBe(true); // 批准真实落盘（防用例空洞通过）
  const out = scanUnfinished(); // 等价重启后扫描
  expect(out.paused).toContain(r.id); // 简报写 resumable，落地字段名 paused（可领取=可恢复，见文件头说明①）
  expect(out.manual).not.toContain(r.id);
  expect(loadDecisionRecord(r.id)!.items.every((i) => i.status === "pending")).toBe(true); // 零重放
});

// ---------- 控制者增补：三条集成增强（只增不减） ----------

test("增强①双路径并发首提交胜出：两个 by 先后异值提交，后者 answered，落盘 answers 归首提交者", () => {
  const r = rec();
  expect(submitAnswers(r.id, "da-1", { q1: "A" })).toEqual({ ok: true });
  expect(submitAnswers(r.id, "da-2", { q1: "B" })).toEqual({ ok: false, reason: "answered" });
  expect(loadDecisionRecord(r.id)!.answers).toMatchObject({ by: "da-1", values: { q1: "A" } }); // 落盘是首提交者的
});
test("增强②同值重复提交：ok:true 且不产生第二条 answers（落盘重读验证）", () => {
  const r = rec();
  let t = 1000;
  setClock(() => ++t); // 计数时钟：若被重写 at 必然不同，"未重写"判定因此可证伪（用例内局部注入，finally 复原）
  try {
    expect(submitAnswers(r.id, "da-1", { q1: "A" })).toEqual({ ok: true });
    const first = loadDecisionRecord(r.id)!.answers;
    expect(submitAnswers(r.id, "da-1", { q1: "A" })).toEqual({ ok: true }); // 同值 → 返回原结果（消息重投去重）
    expect(loadDecisionRecord(r.id)!.answers).toEqual(first); // at 未变 → 未发生重写，仅一条 answers
  } finally {
    setClock(() => Date.now());
  }
});
test("增强③assertWriter 闸门串联：acquire 后持锁 token 放行、非持锁 token 在写前被拦", () => {
  const l1 = acquireDecisionLock("projA");
  if (!l1.ok) throw new Error("前置失败：应取得锁");
  expect(() => assertWriter("projA", l1.token)).not.toThrow(); // 持锁者过闸门后落盘真实发生
  const r = rec();
  expect(loadDecisionRecord(r.id)).not.toBeNull();
  expect(() => assertWriter("projA", "second-service-token")).toThrow(); // 非持锁 token 在写前被拦
});
