import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { acquireDecisionLock, releaseDecisionLock, assertWriter } from "./decision-lock";
import { DECISION_DIR } from "./paths";

beforeEach(() => { process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-")); });

describe("decision-lock", () => {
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
  test("锁文件结构残缺但 host 可读且非本机 → 仍拒 multi-host（宁拒勿放）", () => {
    mkdirSync(join(DECISION_DIR(), "locks"), { recursive: true });
    writeFileSync(join(DECISION_DIR(), "locks", "projD.lock"),
      JSON.stringify({ host: "other-host", pid: "not-a-number" }));
    const l = acquireDecisionLock("projD");
    expect(l).toMatchObject({ ok: false, reason: "multi-host" });
  });

  // 兑底主分支：acquire 后 token 不匹配即拦、持锁者本人 token 放行（【重要#1】）
  test("assertWriter：token 不匹配即拦，持锁者本人 token 放行", () => {
    const l = acquireDecisionLock("projE");
    if (!l.ok) throw new Error("前置失败：应取得锁");
    expect(() => assertWriter("projE", "wrong-token")).toThrow(/token 不匹配/);
    expect(() => assertWriter("projE", l.token)).not.toThrow();
  });
  test("assertWriter：外来 host 的锁即拦（host 分支）", () => {
    mkdirSync(join(DECISION_DIR(), "locks"), { recursive: true });
    writeFileSync(join(DECISION_DIR(), "locks", "projF.lock"),
      JSON.stringify({ host: "other-host", pid: process.pid, token: "t", holder: "other", at: 0 }));
    expect(() => assertWriter("projF", "t")).toThrow(/其他主机/);
  });
  test("assertWriter：pid 已死的锁即拦（pid 分支）", () => {
    mkdirSync(join(DECISION_DIR(), "locks"), { recursive: true });
    writeFileSync(join(DECISION_DIR(), "locks", "projG.lock"),
      JSON.stringify({ host: hostname(), pid: 99999999, token: "t", holder: "old", at: 0 }));
    expect(() => assertWriter("projG", "t")).toThrow(/已死/);
  });

  // 控制者裁决（任务 1 审查）：workspace 名经 encodeURIComponent 后拼路径，
  // 含 ../ 或 / 的名字不得产生 DECISION_DIR 之外的文件。
  test("含 ../ 或 / 的 workspace 名不产生 DECISION_DIR 之外的文件", () => {
    const dir = DECISION_DIR();
    const l1 = acquireDecisionLock("../evil");
    expect(l1.ok).toBe(true);
    const l2 = acquireDecisionLock("a/b");
    expect(l2.ok).toBe(true);
    // 锁全部收敛为单段编码文件名，落在 locks/ 内，无子目录、无逃逸
    expect(readdirSync(join(dir, "locks")).sort()).toEqual(
      [encodeURIComponent("../evil"), encodeURIComponent("a/b")].map((x) => `${x}.lock`).sort()
    );
    // 穿越产物不存在：naive 拼接会把 ../evil.lock 写到 DECISION_DIR 根、a/b.lock 写进子目录
    expect(existsSync(join(dir, "evil.lock"))).toBe(false);
    expect(existsSync(join(dir, "locks", "a"))).toBe(false);
    // 正常路径读回持锁状态后可释放，证明读写用同一构造（往返命中同一文件）
    if (l1.ok) releaseDecisionLock("../evil", l1.token);
    expect(readdirSync(join(dir, "locks")).sort()).toEqual([`${encodeURIComponent("a/b")}.lock`]);
  });
});
