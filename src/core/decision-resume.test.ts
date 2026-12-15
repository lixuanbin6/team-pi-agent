// decision-resume.test.ts — 暂停恢复与重启扫描（统一决策阶段一·任务 5）
// 验证重点：中断恢复——暂停后无遗留 timer；恢复由唯一领取者核对 origin 与账号；
// 返回体只有已保存回答与逐项进度；重启扫描只读+标记，零执行调用。
import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pendingAsks } from "./ask-gate";
import { createDecisionRecord, loadDecisionRecord, submitAnswers, serviceNow, setItemStatus } from "./decision-store";
import { assignAccountId, removeAccount } from "./decision-accounts";
import { pauseForDecision, claimResume, scanUnfinished } from "./decision-resume";

beforeEach(() => { process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-")); pendingAsks.clear(); });
const rec = () => createDecisionRecord({ // 同任务 2 的 minInput
  planVersion: 3, workspace: "projA", accountId: "da-1",
  origin: { task: "T1", session: "s1", step: "create" }, source: "web" as const,
  deadlineAt: serviceNow() + 48 * 3600_000,
  items: [{ itemId: "i1", kind: "yunxiao.create", title: "父任务", payload: {}, status: "pending" as const }],
});

test("pauseAsksOf 清表并 resolve 暂停提示；pauseForDecision 置 paused", () => {
  const r = rec();
  let got = "";
  const timer = setTimeout(() => {}, 60_000);
  pendingAsks.set("ask-1", { key: "s1", question: "q", resolve: (v: string) => { got = v; }, timer });
  // 钉住验证重点⑤「暂停后无遗留 timer」：spy 全局 clearTimeout，断言正是该句柄被清
  const origClear = globalThis.clearTimeout;
  const cleared: unknown[] = [];
  globalThis.clearTimeout = ((t?: unknown) => { cleared.push(t); (origClear as (t?: unknown) => void)(t); }) as typeof clearTimeout;
  try { pauseForDecision("s1", r.id); } finally { globalThis.clearTimeout = origClear; }
  expect(cleared).toEqual([timer]); // 60s 假 timer 被 clearTimeout，进程可自然退出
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
  if (got.ok) {
    expect(Object.keys(got).sort()).toEqual(["answers", "items", "ok"]);
    expect(got.items[0]).not.toHaveProperty("payload"); // 钉住验证重点④：逐项进度剥离 payload（执行指令），非仅顶层
  }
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
  expect(loadDecisionRecord(r.id)!.resumeFlag).toBe("none"); // 钉住验证重点①：版本不符零写——连 setResumeFlag 都未调（初始值未被改）
});

// ---------- 阶段二任务 1：扫描可观测、取消不复活、名单联动清理（六条断言之 ⑤⑥）----------
import { setApproval, cancelDecision } from "./decision-store";
import { canApprove, setApproveAllowlist } from "./decision-accounts";

test("⑤ 扫描可观测：answered=已答未签发；claimedCount 计数；ScanResult 形状固定四字段", () => {
  const answeredOnly = rec(); // 已答未签发
  submitAnswers(answeredOnly.id, "da-1", { q1: "A" });
  const answeredApproved = rec(); // 已答已签发 → 不属 answered
  submitAnswers(answeredApproved.id, "da-1", { q1: "A" });
  setApproval(answeredApproved.id, { by: "da-1", at: serviceNow(), itemIds: ["i1"], expiresAt: serviceNow() + 60_000 });
  const claimed = rec(); // 已答且被唯一领取者领取 → claimedCount 计数
  submitAnswers(claimed.id, "da-1", { q1: "A" });
  expect(claimResume(claimed.id, { task: "T1", session: "s1", step: "create" }, "da-1").ok).toBe(true);
  const out = scanUnfinished();
  expect(Object.keys(out).sort()).toEqual(["answered", "claimedCount", "manual", "paused"]); // 形状变更钉住
  expect(out.answered).toContain(answeredOnly.id);
  expect(out.answered).not.toContain(answeredApproved.id);
  expect(out.paused).not.toContain(answeredOnly.id); // 已答不重标（既有语义不变）
  expect(out.claimedCount).toBe(1);
});

// ---------- 阶段三终审修复 3(a)：崩溃残留 claimed → 扫描转人工 ----------
// 进程在领取落盘后、结果落盘前崩溃 → item 停 claimed：run 恒 409、执行器恒 busy，
// 唯一出路手工改 JSON；规格「超时、重启或写入结果保存失败时先查远端，不能唯一对应就
// 转待核实」在重启路径上此前连机会都没有。扫描遇「有 approval 且存在 claimed item」
// → setResumeFlag "manual"（转人工），处置三态见 docs/DECISION-DEPLOY.md §5。
test("终审修复(a)：批准后执行中崩溃（claimed 残留）→ 扫描标 manual 且落盘，不再永久卡死", () => {
  const r = rec();
  submitAnswers(r.id, "da-1", { q1: "A" });
  setApproval(r.id, { by: "da-1", at: serviceNow(), itemIds: ["i1"], expiresAt: serviceNow() + 60_000 });
  setItemStatus(r.id, "i1", "claimed"); // 领取已落盘、结果未落盘 = 崩溃残留形态
  const out = scanUnfinished();
  expect(out.manual).toContain(r.id);
  expect(out.paused).not.toContain(r.id);
  expect(out.answered).not.toContain(r.id); // 不落「已答未签发」桶（有 approval）
  expect(out.claimedCount).toBe(0); // claimedCount 是 ask 流 resumeFlag=claimed 的语义，非 item 状态
  expect(loadDecisionRecord(r.id)?.resumeFlag).toBe("manual"); // 转人工已落盘
});
test("终审修复(a)对照：批准全终态/仅待答（无 claimed item）不进 manual，不扩大打击面", () => {
  const doneAll = rec();
  submitAnswers(doneAll.id, "da-1", { q1: "A" });
  setApproval(doneAll.id, { by: "da-1", at: serviceNow(), itemIds: ["i1"], expiresAt: serviceNow() + 60_000 });
  setItemStatus(doneAll.id, "i1", "done"); // 全终态：正常完成残留，不转人工
  const answeredOnly = rec();
  submitAnswers(answeredOnly.id, "da-1", { q1: "A" }); // 已答未签发：answered 语义不变
  const out = scanUnfinished();
  expect(out.manual).not.toContain(doneAll.id);
  expect(out.manual).not.toContain(answeredOnly.id);
  expect(out.answered).toContain(answeredOnly.id);
  expect(loadDecisionRecord(doneAll.id)?.resumeFlag).toBe("none"); // 零写
});
test("⑤增强：取消不复活——cancelled 记录扫描跳过，不进 paused/manual，resumeFlag 不被改写", () => {
  const r = rec();
  expect(cancelDecision(r.id, "user", "card-dismissed")).toBe(true);
  const out = scanUnfinished();
  expect(out.paused).not.toContain(r.id); // 修复前会被重标 paused，把已取消记录复活回恢复管线
  expect(out.manual).not.toContain(r.id); // 版本不符也不报告（取消终止态，先于版本核对）
  expect(scanUnfinished(99).manual).not.toContain(r.id);
  expect(loadDecisionRecord(r.id)?.resumeFlag).toBe("none"); // 扫描零写：cancel 落的 none 未被改成 paused
});
test("⑥ removeAccount 联动清理各工作区 allowlist 中的旧编号，其余编号不误伤", () => {
  const old = assignAccountId("alex");
  setApproveAllowlist("projA", [old]);
  setApproveAllowlist("projB", [old, "da-other"]);
  removeAccount("alex");
  expect(canApprove("projA", old)).toBe(false); // 清理后旧编号不得放行
  expect(canApprove("projB", old)).toBe(false);
  expect(canApprove("projB", "da-other")).toBe(true); // 他人编号原样保留
});

// ---------- 补充裁决（控制者）：claimResume 拦截已取消记录 ----------
// "取消不继续"覆盖恢复路径：已取消记录为终态，先于 manual/claim 核验拒绝领取。
test("裁决①：cancelDecision 后 claimResume → cancelled（终态优先于 manual/claim）", () => {
  const r = rec();
  expect(cancelDecision(r.id, "user", "card-dismissed")).toBe(true);
  expect(claimResume(r.id, { task: "T1", session: "s1", step: "create" }, "da-1"))
    .toEqual({ ok: false, reason: "cancelled" });
});
