// decision-gate.test.ts — kernel 决策写闸（统一决策阶段二·任务 3）
// 隔离：beforeEach 重指 TEAM_PI_DECISION_DIR 临时目录并复位模块内 token（test-only reset）
import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync, unlinkSync, readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { DECISION_DIR } from "./paths";
import { acquireDecisionLock } from "./decision-lock";
import {
  initDecisionGate,
  gateReady,
  guardedWrite,
  currentWorkspaceName,
  __resetDecisionGateForTest,
} from "./decision-gate";
import { createDecisionRecord, serviceNow } from "./decision-store";
import { decisionsRoutes } from "../routes/decisions";

beforeEach(() => {
  process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-"));
  __resetDecisionGateForTest();
});

describe("decision-gate", () => {
  test("①initDecisionGate 后 gateReady true 且锁文件持有者为 kernel", () => {
    expect(gateReady()).toBe(false);
    const res = initDecisionGate("projA");
    expect(res).toEqual({ ok: true });
    expect(gateReady()).toBe(true);
    expect(currentWorkspaceName()).toBe("projA");
    const raw = JSON.parse(readFileSync(join(DECISION_DIR(), "locks", "projA.lock"), "utf8"));
    // 锁接口不收自定义 holder：decision-lock 以 host/pid 标识持有者，断言本进程持有即“闸门持有”
    expect(raw.holder).toBe(`${hostname()}/${process.pid}`);
    expect(raw.host).toBe(hostname());
    expect(raw.pid).toBe(process.pid);
  });

  test("②第二个进程内 acquireDecisionLock 同工作区返回 held", () => {
    expect(initDecisionGate("projB")).toEqual({ ok: true });
    const second = acquireDecisionLock("projB");
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("held");
  });

  test("③guardedWrite 正常执行 fn 并返回值", () => {
    initDecisionGate("projC");
    expect(guardedWrite(() => 41 + 1)).toBe(42);
    const seen: string[] = [];
    expect(guardedWrite(() => { seen.push("ran"); return seen.length; })).toBe(1);
    expect(seen).toEqual(["ran"]);
  });

  test("④锁文件被删后 guardedWrite 重取锁成功执行", () => {
    initDecisionGate("projD");
    const lockPath = join(DECISION_DIR(), "locks", "projD.lock");
    expect(existsSync(lockPath)).toBe(true);
    unlinkSync(lockPath);
    // 前置 assertWriter 失败（无锁文件）→ fn 未执行 → 重取（全新领取）→ once 重跑，fn 恰执行一次
    expect(guardedWrite(() => "recovered")).toBe("recovered");
    expect(gateReady()).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
    expect(guardedWrite(() => "again")).toBe("again");
  });

  test("④b 写后锁丢失（回读自检失败）→ 重取重跑 fn，结果仍正确", () => {
    initDecisionGate("projD2");
    const lockPath = join(DECISION_DIR(), "locks", "projD2.lock");
    let runs = 0;
    const out = guardedWrite(() => {
      runs += 1;
      if (runs === 1) unlinkSync(lockPath); // 首次 fn 成功后模拟锁被夺（写后回读将失败）
      return `run-${runs}`;
    });
    expect(out).toBe("run-2"); // 回读失败 → 重取 → fn 重跑一次
    expect(runs).toBe(2);
  });

  test("④c fn 自身异常（锁完好）不重试：抛原错误且 fn 只执行一次", () => {
    initDecisionGate("projD3");
    let runs = 0;
    expect(() => guardedWrite(() => { runs += 1; throw new Error("boom"); })).toThrow("boom");
    expect(runs).toBe(1);
  });

  test("⑤multi-host 场景 initDecisionGate 拒绝且 gateReady false", () => {
    const lockPath = join(DECISION_DIR(), "locks", "projE.lock");
    mkdirSync(join(DECISION_DIR(), "locks"), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ host: "other-host", pid: process.pid, token: "t", holder: "elsewhere", at: Date.now() }));
    const res = initDecisionGate("projE");
    expect(res).toEqual({ ok: false, reason: "multi-host" });
    expect(gateReady()).toBe(false);
    expect(() => guardedWrite(() => "x")).toThrow();
  });
});

describe("决策列表投影带 questions（2026-12-17 AskDock 改造）", () => {
  test("GET /decisions 列表项携带 ask.questions（刷新后选项不丢）", async () => {
    initDecisionGate("proj-askq");
    guardedWrite(() => createDecisionRecord({
      planVersion: 0, workspace: "proj-askq", accountId: "da-kernel",
      origin: { task: "ask", session: "TKT-AQ:developer", step: "ask_user" },
      source: "web", deadlineAt: serviceNow() + 3600_000, items: [],
      summary: "单测类名用哪个？",
      ask: { questions: [{ question: "单测类名用哪个？", recommended: 0, options: [{ label: "A" }, { label: "B" }] }] },
    }));
    const rt = decisionsRoutes();
    const res = await rt["GET /decisions"](new Request("http://x/decisions?session=TKT-AQ:developer"));
    const body = await res.json() as any;
    expect(body.decisions).toHaveLength(1);
    expect(body.decisions[0].ask?.questions?.[0]?.options).toHaveLength(2);
    expect(body.decisions[0].ask?.questions?.[0]?.recommended).toBe(0);
  });
});
