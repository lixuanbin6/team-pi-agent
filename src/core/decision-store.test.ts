import { describe, test, expect, beforeEach, mock } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import * as FS from "node:fs";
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
