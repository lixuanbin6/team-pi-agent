import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignAccountId, rebindOperator, removeAccount, accountIdOf, canApprove, setApproveAllowlist } from "./decision-accounts";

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
