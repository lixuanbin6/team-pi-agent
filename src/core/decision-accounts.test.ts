import { describe, test, expect, beforeEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { assignAccountId, rebindOperator, removeAccount, accountIdOf, canApprove, setApproveAllowlist } from "./decision-accounts";
import { DECISION_DIR } from "./paths";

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

// 递归收集 root 下的全部条目（相对路径，排序），用作穿越防护的目录快照
function walk(root: string, base: string = root, acc: string[] = []): string[] {
  for (const e of readdirSync(base, { withFileTypes: true })) {
    const p = join(base, e.name);
    acc.push(relative(root, p));
    if (e.isDirectory()) walk(root, p, acc);
  }
  return acc.sort();
}

test("恶意 workspace 名不得逃出 DECISION_DIR：编码落 allowlist/ 内，原始名可往返", () => {
  // 自建受控哨兵容器：把 DECISION_DIR 挪到它的子目录，父目录快照即完全受控
  const guard = mkdtempSync(join(tmpdir(), "dec-guard-"));
  const inner = join(guard, "decision-root");
  mkdirSync(inner);
  process.env.TEAM_PI_DECISION_DIR = inner;

  const evil = "../../escaped"; // 含 / 与 ..，修复前可经 mkdirSync/renameSync 写到 DECISION_DIR 之外
  setApproveAllowlist(evil, ["da-x"]);
  const after = walk(guard);

  // (a) DECISION_DIR 之外零新文件：快照不得出现 decision-root（含其子树）之外的任何条目
  // （修复前会多出 "escaped.json" → 失败；修复后仅 decision-root/allowlist/<编码名>.json）
  expect(after.filter((p) => p !== "decision-root" && !p.startsWith("decision-root/"))).toEqual([]);
  // (b) 编码后文件落在 allowlist/ 内
  expect(existsSync(join(DECISION_DIR(), "allowlist", encodeURIComponent(evil) + ".json"))).toBe(true);
  // (c) canApprove 用原始 workspace 名往返命中同一文件
  expect(canApprove(evil, "da-x")).toBe(true);
});
