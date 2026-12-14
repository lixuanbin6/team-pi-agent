import { describe, test, expect, beforeEach, mock } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import * as FS from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDecisionRecord,
  loadDecisionRecord,
  submitAnswers,
  setItemStatus,
  setApproval,
  cancelDecision,
  setResumeFlag,
  serviceNow,
} from "./decision-store";
import { approveItems, checkActionAllowed } from "./decision-authz";
import { assignAccountId, setApproveAllowlist } from "./decision-accounts";
import { DECISION_DIR } from "./paths";

beforeEach(() => { process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-")); });
const minInput = () => ({
  planVersion: 3, workspace: "projA", accountId: "da-1",
  origin: { task: "T1", session: "s1", step: "create" }, source: "web" as const,
  deadlineAt: serviceNow() + 48 * 3600_000,
  items: [{ itemId: "i1", kind: "yunxiao.create", title: "父任务", payload: {}, status: "pending" as const }],
});

describe("decision-store", () => {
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
});

// ---------- 跨工作区同号撞车兜底（终审修复·方案②：回读校验 + 有界重试）----------
// 真实撞车窗口在 nextRecordId 读号与记录 rename 落盘之间，预置文件无法复刻（recoveredSeq
// 目录扫描地板会跳过一切已存在编号）；故经 mock.module 在记录 rename 落盘后即时注入另一
// 服务（projB）的同号并发写，精确复刻竞态败者视角。mock 仅在本用例存活，finally 即还原。
const realRename = FS.renameSync;
const foreignRecord = (id: string) =>
  JSON.stringify(
    { ...minInput(), workspace: "projB", origin: { task: "T9", session: "s9", step: "other" }, id, answers: null, approval: null, resumeFlag: "none" },
    null, 2,
  );

/** 拦截记录文件的 rename：落盘后立刻被 "另一服务" 用 projB 同号记录覆盖（模拟并发后写胜出） */
function hijackRecordRename(mode: "once" | "always"): void {
  let fired = false;
  mock.module("node:fs", () => ({
    ...FS,
    renameSync: (tmp: string, target: string) => {
      (realRename as (a: string, b: string) => void)(tmp, target);
      const m = /records[/\\]dc-(\d+)\.json$/.exec(target);
      if (m && (mode === "always" || !fired)) {
        fired = true;
        writeFileSync(target, foreignRecord(`dc-${m[1]}`));
      }
    },
  }));
}
function restoreFs(): void {
  mock.module("node:fs", () => ({ ...FS, renameSync: realRename }));
}

describe("跨工作区 id 撞车兜底", () => {
  test("预置他人同号记录：跳下一号创建，绝不覆盖他人记录", () => {
    mkdirSync(join(DECISION_DIR(), "records"), { recursive: true });
    writeFileSync(join(DECISION_DIR(), "records", "dc-6.json"), foreignRecord("dc-6"));
    writeFileSync(join(DECISION_DIR(), "id-seq.json"), JSON.stringify({ seq: 6 }));
    const mine = createDecisionRecord(minInput());
    expect(mine.id).toBe("dc-7"); // 跳到下一号
    expect(loadDecisionRecord("dc-6")?.workspace).toBe("projB"); // 他人记录完好
    expect(loadDecisionRecord("dc-7")?.workspace).toBe("projA");
  });
  test("并发服务抢先覆盖同号：回读识破，跳下一号重建，不静默丢记录", () => {
    hijackRecordRename("once");
    try {
      const mine = createDecisionRecord(minInput());
      expect(mine.id).toBe("dc-2"); // dc-1 被并发服务覆盖 → 回读识破后重取下一号
      expect(loadDecisionRecord("dc-1")?.workspace).toBe("projB"); // 并发服务的记录在盘
      expect(loadDecisionRecord("dc-2")?.workspace).toBe("projA"); // 本次的记录在盘
      expect(loadDecisionRecord(mine.id)?.id).toBe(mine.id); // 返回体与盘上内容一致（不静默丢）
    } finally {
      restoreFs();
    }
  });
  test("连续撞车超上限：宁失败不静默，抛错拒创", () => {
    hijackRecordRename("always");
    try {
      expect(() => createDecisionRecord(minInput())).toThrow(/撞车/);
    } finally {
      restoreFs();
    }
  });
});

// ---------- 阶段二任务 1：取消语义、签发清单校验（六条断言之 ①②③④ + 审查重点③增强）----------
// 断言逐字来自计划任务 1 步骤 1；用例置于撞车兜底 describe 之后，避开 mock.module
// 对 node:fs 的劫持窗口（hijack 在用例内注入、finally 复原）。
describe("阶段二任务 1：取消语义与签发校验", () => {
  test("① cancelDecision 后 submitAnswers → {ok:false,reason:\"cancelled\"}，且取消判定优先于 expired", () => {
    // deadline 已过的记录：若取消判定不优先于 expired，将误返回 expired（计划全局约束逐字）
    const r = createDecisionRecord({ ...minInput(), deadlineAt: serviceNow() - 1 });
    expect(cancelDecision(r.id, "user", "card-dismissed")).toBe(true);
    expect(submitAnswers(r.id, "da-1", { q1: "A" })).toEqual({ ok: false, reason: "cancelled" });
  });
  test("② cancel 后 setApproval → false 且落盘记录 approval===null（不再接受新签发）", () => {
    const r = createDecisionRecord(minInput());
    expect(cancelDecision(r.id, "user", "no")).toBe(true);
    expect(
      setApproval(r.id, { by: "da-1", at: serviceNow(), itemIds: ["i1"], expiresAt: serviceNow() + 60_000 }),
    ).toBe(false);
    const got = loadDecisionRecord(r.id)!;
    expect(got.approval).toBeNull();
    expect(got.cancelled).toMatchObject({ by: "user", reason: "no" }); // cancelled:{by,at,reason} 落盘
  });
  test("③ cancelDecision：不存在 → false；取消 → true；已 cancelled 再取消 → true（幂等且不覆写首次元数据）", () => {
    expect(cancelDecision("dc-404", "user", "nope")).toBe(false);
    const r = createDecisionRecord(minInput());
    expect(cancelDecision(r.id, "user", "first")).toBe(true);
    expect(cancelDecision(r.id, "user", "second")).toBe(true);
    expect(loadDecisionRecord(r.id)?.cancelled?.reason).toBe("first"); // 幂等 = 保留首次 {by,at,reason}
  });
  test("④ approveItems 签发前置：itemIds 非空且 ⊆ record.items，否则 false 不落盘", () => {
    const op = assignAccountId("opal");
    setApproveAllowlist("projA", [op]); // 让存活/名单核验通过，使失败只能来自清单校验本身
    const r = createDecisionRecord(minInput()); // items 仅含 i1
    expect(approveItems(r.id, op, [], serviceNow())).toBe(false); // 空清单
    expect(approveItems(r.id, op, ["ghost"], serviceNow())).toBe(false); // ghost 不在 record.items
    expect(loadDecisionRecord(r.id)?.approval).toBeNull();
    expect(approveItems(r.id, op, ["i1"], serviceNow())).toBe(true); // 正控：清单校验之外链路完好
  });
  test("增强（审查重点③）：取消即终止——已有有效批准的记录 cancel 后 checkActionAllowed → cancelled", () => {
    const op = assignAccountId("rex");
    setApproveAllowlist("projA", [op]);
    const r = createDecisionRecord(minInput());
    expect(approveItems(r.id, op, ["i1"], serviceNow())).toBe(true); // 批准先于取消真实落盘
    expect(cancelDecision(r.id, "user", "card-dismissed")).toBe(true);
    // 已成功项不回退：盘上批准保留；但取消后执行侧一律拒绝（十态"撤销"最高优先）
    expect(loadDecisionRecord(r.id)?.approval).not.toBeNull();
    expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
      .toEqual({ allowed: false, reason: "cancelled" });
  });
});

// ---------- 修复循环第 1 轮（控制者裁决）：cancelled 后 setItemStatus/setResumeFlag 分治 ----------
describe("修复循环第 1 轮：恢复标记拒绝与状态回写放行", () => {
  test("取消后 setResumeFlag → false 且磁盘 resumeFlag 仍 \"none\"（已取消不得重回暂停/领取状态）", () => {
    const r = createDecisionRecord(minInput());
    expect(cancelDecision(r.id, "user", "card-dismissed")).toBe(true);
    expect(setResumeFlag(r.id, "paused")).toBe(false);
    expect(loadDecisionRecord(r.id)?.resumeFlag).toBe("none"); // 未被改写
    expect(setResumeFlag(r.id, "claimed")).toBe(false); // 领取标记同样拒绝
    expect(loadDecisionRecord(r.id)?.resumeFlag).toBe("none");
  });
  test("取消后 setItemStatus 仍放行并落盘（外部已执行的状态回写是审计事实，取消不抹掉已发生的事）", () => {
    // 理由：执行拦截由 approveItems（不再接受新签发）与 checkActionAllowed（cancelled
    // 拒绝放行新动作）承担；外部系统在取消前已真实执行、取消后才回写的终态是事实记录，
    // 拒收会造成盘面与外部世界不一致，审计链断裂。
    const r = createDecisionRecord(minInput());
    expect(cancelDecision(r.id, "user", "card-dismissed")).toBe(true);
    expect(setItemStatus(r.id, "i1", "done", "ext-ref")).toBe(true);
    expect(loadDecisionRecord(r.id)?.items[0]).toMatchObject({ status: "done", externalRef: "ext-ref" });
  });
});
