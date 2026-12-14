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
    // 首次写入触发 assertWriter 失败 → 重取（无锁文件 = 全新领取）→ fn 再执行一次并成功
    expect(guardedWrite(() => "recovered")).toBe("recovered");
    expect(gateReady()).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
    // 重取后闸门继续工作
    expect(guardedWrite(() => "again")).toBe("again");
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
