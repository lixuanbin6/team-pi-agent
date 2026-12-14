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
