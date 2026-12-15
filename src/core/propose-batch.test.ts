// propose-batch.test.ts — propose_yunxiao_batch 工具测试（统一决策阶段三·入口裁决落地）
// 覆盖：①合法提案→记录冻结+帧带 recordId+审计 ②kind 越界拒绝 ③空 items 拒绝
// ④gate 未就绪降级 isError ⑤summary 截断 120 ⑥payload 冻结透传
// 隔离：beforeEach 重指 TEAM_PI_DECISION_DIR + 复位写闸 + initDecisionGate（除⑤降级用例）
import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECISION_DIR } from "./paths";
import { initDecisionGate, __resetDecisionGateForTest } from "./decision-gate";
import { loadDecisionRecord } from "./decision-store";
import { readAudit } from "./audit";
import { subscribe } from "./bus";
import { createProposeYunxiaoBatchTool } from "./propose-batch";

const items2 = [
  { kind: "yunxiao.create", title: "父任务", payload: { subject: "父任务" } },
  { kind: "yunxiao.create", title: "子任务", payload: { subject: "子任务", parentWorkItemId: "PARENT" } },
];

beforeEach(() => {
  process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-"));
  __resetDecisionGateForTest();
  initDecisionGate("projA");
});

describe("propose_yunxiao_batch", () => {
  test("①合法提案：记录冻结（items/payload/origin）+ 帧带 recordId + 审计", async () => {
    const tool = createProposeYunxiaoBatchTool("s1");
    const frames: any[] = [];
    const off = subscribe((frame: string) => { const ev = JSON.parse(frame.replace(/^data: /, "").trim()); if (ev.type === "ask") frames.push(ev); });
    const res = await tool.execute("t1", { summary: "走查批次", items: items2 } as any);
    off();
    expect((res as any).isError).toBe(false);
    const recordId = (res as any).details.recordId as string;
    expect(recordId).toMatch(/^dc-\d+$/);
    const rec = loadDecisionRecord(recordId)!;
    expect(rec.items.length).toBe(2);
    expect(rec.items[0].kind).toBe("yunxiao.create");
    expect(rec.items[1].payload.parentWorkItemId).toBe("PARENT");
    expect(rec.origin.session).toBe("s1");
    expect(rec.origin.step).toBe("propose_batch");
    expect(rec.summary).toBe("走查批次");
    expect(frames.length).toBe(1);
    expect(frames[0].recordId).toBe(recordId);
    expect(frames[0].question).toBe("走查批次");
    expect(readAudit().some((a) => a.action === "decision.propose.batch" && a.object === recordId)).toBe(true);
  });

  test("②kind 越界：isError、无记录落盘", async () => {
    const tool = createProposeYunxiaoBatchTool("s1");
    const res = await tool.execute("t1", { summary: "s", items: [{ kind: "yunxiao.delete", title: "x", payload: {} }] } as any);
    expect((res as any).isError).toBe(true);
    expect(existsSync(join(DECISION_DIR(), "records"))).toBe(false);
  });

  test("②b payload 为数组：isError（与 POST /decisions 入口对等）", async () => {
    const tool = createProposeYunxiaoBatchTool("s1");
    const res = await tool.execute("t1", { summary: "s", items: [{ kind: "yunxiao.create", title: "x", payload: ["数组"] }] } as any);
    expect((res as any).isError).toBe(true);
    expect(existsSync(join(DECISION_DIR(), "records"))).toBe(false);
  });

  test("③空 items：isError", async () => {
    const tool = createProposeYunxiaoBatchTool("s1");
    const res = await tool.execute("t1", { summary: "s", items: [] } as any);
    expect((res as any).isError).toBe(true);
  });

  test("④gate 未就绪：isError 降级（不崩、无记录）", async () => {
    __resetDecisionGateForTest(); // 不 init → guardedWrite 抛"未取得决策锁"
    const tool = createProposeYunxiaoBatchTool("s1");
    const res = await tool.execute("t1", { summary: "s", items: items2 } as any);
    expect((res as any).isError).toBe(true);
    expect(existsSync(join(DECISION_DIR(), "records"))).toBe(false);
  });

  test("⑤summary 截断 120", async () => {
    const tool = createProposeYunxiaoBatchTool("s1");
    const res = await tool.execute("t1", { summary: "长".repeat(300), items: items2 } as any);
    const recordId = (res as any).details.recordId as string;
    expect(loadDecisionRecord(recordId)!.summary!.length).toBe(120);
  });

  test("⑥payload 冻结透传：后续改调用方对象不影响盘上记录", async () => {
    const tool = createProposeYunxiaoBatchTool("s1");
    const payload = { subject: "原始" };
    const res = await tool.execute("t1", { summary: "s", items: [{ kind: "yunxiao.create", title: "t", payload }] } as any);
    payload.subject = "篡改";
    const recordId = (res as any).details.recordId as string;
    expect((loadDecisionRecord(recordId)!.items[0].payload as any).subject).toBe("原始");
  });
});
