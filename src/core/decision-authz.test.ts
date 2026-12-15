// decision-authz.test.ts — 授权范围校验（统一决策阶段一·任务 4，验证重点：范围授权）
//
// 简报七条用例逐字保留；另按控制者裁决（任务 1 审查）增补两条：账号存活核验与
// 批准名单核验（属只增，提交信息不变）。
//
// beforeEach 除简报的两行隔离/时钟复位外，还种子化一个存活账号（operator "alice"
// ↔ 编号 "da-1"）并把 "da-1" 列入 projA 批准名单——裁决①要求签发前核验 by 是
// 存活账号，简报用例硬编码 by="da-1"，故须先让 "da-1" 真实存活，七条用例才与
// 裁决共存。assignAccountId 只能生成随机号，测试固件直接按 accounts.json 存储
// 形态写入已知编号（仓库既有惯例：decision-store.test.ts 也直接手写记录文件）。
import { describe, test, expect, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDecisionRecord, loadDecisionRecord, submitAnswers, setItemStatus, setApproval, setClock, serviceNow, type DecisionItem } from "./decision-store";
import { removeAccount, setApproveAllowlist } from "./decision-accounts";
import { DECISION_DIR } from "./paths";
import { approveItems, checkActionAllowed } from "./decision-authz";

beforeEach(() => {
  process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-"));
  setClock(() => Date.now());
  // 种子：operator "alice" 映射到编号 "da-1"（存活账号），并列入 projA 批准名单
  mkdirSync(DECISION_DIR(), { recursive: true });
  writeFileSync(
    join(DECISION_DIR(), "accounts.json"),
    JSON.stringify({ alice: { id: "da-1", createdAt: 0 } }),
  );
  setApproveAllowlist("projA", ["da-1"]);
});

const rec = (
  items: DecisionItem[] = [{ itemId: "i1", kind: "yunxiao.create", title: "父任务", payload: {}, status: "pending" as const }],
) =>
  createDecisionRecord({
    // 同任务 2 的 minInput（items 可注入，缺省同任务 2 单条 i1）
    planVersion: 3, workspace: "projA", accountId: "da-1",
    origin: { task: "T1", session: "s1", step: "create" }, source: "web" as const,
    deadlineAt: serviceNow() + 48 * 3600_000,
    items,
  });

test("清单内 + 已批准 + 未过期 → allowed", () => {
  const r = rec();
  expect(approveItems(r.id, "da-1", ["i1"], serviceNow())).toBe(true);
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" })).toEqual({ allowed: true });
});
test("清单外动作 → not-in-list", () => {
  const r = rec();
  approveItems(r.id, "da-1", ["i1"], serviceNow());
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.delete" }))
    .toEqual({ allowed: false, reason: "not-in-list" });
});
test("仅回答文本含“确认创建”，无批准动作 → no-approval", () => {
  const r = rec();
  submitAnswers(r.id, "da-1", { q1: "确认创建" });
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
    .toEqual({ allowed: false, reason: "no-approval" });
});
test("否定回答不产生批准 → no-approval", () => {
  const r = rec();
  submitAnswers(r.id, "da-1", { q1: "不创建" });
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
    .toEqual({ allowed: false, reason: "no-approval" });
});
test("批准后超过 30 分钟 → grant-expired", () => {
  const r = rec();
  approveItems(r.id, "da-1", ["i1"], 0);
  setClock(() => 31 * 60_000);
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
    .toEqual({ allowed: false, reason: "grant-expired" });
});
test("全部终态 → grant-consumed（完成即失效）", () => {
  const r = rec();
  approveItems(r.id, "da-1", ["i1"], serviceNow());
  setItemStatus(r.id, "i1", "done");
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
    .toEqual({ allowed: false, reason: "grant-consumed" });
});
test("时钟回拨（now < 批准时刻）→ clock-invalid，不复活授权", () => {
  const r = rec();
  approveItems(r.id, "da-1", ["i1"], 10_000);
  setClock(() => 5_000);
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
    .toEqual({ allowed: false, reason: "clock-invalid" });
});

// ---- 控制者裁决增补（只增）：签发前核验账号存活与批准名单，任一不满足 false 且不落盘 ----

test("被删账号即使编号残留在名单里也不能签发（删除重建不得继承）", () => {
  const r = rec();
  removeAccount("alice"); // 编号 "da-1" 的映射已删
  // 阶段二任务 1（必带项⑤）起 removeAccount 联动清理名单；此处重种残留名单，
  // 钉住裁决①的存活核验是独立防线：即便名单残留旧编号（遗留文件/清理失效），签发仍被拒
  setApproveAllowlist("projA", ["da-1"]);
  expect(approveItems(r.id, "da-1", ["i1"], serviceNow())).toBe(false);
  expect(loadDecisionRecord(r.id)!.approval).toBeNull(); // 不落盘
});
test("账号存活但不在批准名单 → false 且不落盘（名单变化不能转移旧批准）", () => {
  const r = rec();
  setApproveAllowlist("projA", []); // 账号存活，但名单清空
  expect(approveItems(r.id, "da-1", ["i1"], serviceNow())).toBe(false);
  expect(loadDecisionRecord(r.id)!.approval).toBeNull(); // 不落盘
});

// ---- 控制者裁决（修复第 1 轮）：grant-consumed 按批准清单判定，非记录全集 ----

const twoItems = () => [
  { itemId: "i1", kind: "yunxiao.create", title: "父任务", payload: {}, status: "pending" as const },
  { itemId: "i2", kind: "yunxiao.delete", title: "删除", payload: {}, status: "pending" as const },
];

test("部分批准：批准清单全终态即失效，未批准的 pending item 不让授权存活", () => {
  const r = rec(twoItems());
  approveItems(r.id, "da-1", ["i1"], serviceNow()); // 只批准 i1
  setItemStatus(r.id, "i1", "done"); // i2 仍 pending，但不在批准清单内
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
    .toEqual({ allowed: false, reason: "grant-consumed" });
});
test("批准清单未全终态 → 非 grant-consumed（对照：i1 done、i2 pending 且 i2 在清单）", () => {
  const r = rec(twoItems());
  approveItems(r.id, "da-1", ["i1", "i2"], serviceNow()); // 清单含两条
  setItemStatus(r.id, "i1", "done"); // i2 仍 pending 且在清单内 → 授权未消耗
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
    .toEqual({ allowed: true });
});
test("清单引用记录不存在的 item → 按未终态处理，不触发 grant-consumed（fail-closed 不抛错）", () => {
  const r = rec(); // 记录仅 i1
  // 阶段二任务 1 起 approveItems 校验 itemIds ⊆ record.items（ghost 被拒、不落盘，
  // 见 decision-store.test.ts ④）；本用例钉的是 checkActionAllowed 对"清单引用
  // 不存在 item"的容错，故改经 store 层 setApproval 直接种子化含 ghost 的批准
  // （与 approveItems 原写入形态逐字段一致），末尾断言不变
  const now = serviceNow();
  setApproval(r.id, { by: "da-1", at: now, itemIds: ["i1", "ghost"], expiresAt: now + 30 * 60_000 });
  setItemStatus(r.id, "i1", "done");
  expect(checkActionAllowed(loadDecisionRecord(r.id)!, "i1", { kind: "yunxiao.create" }))
    .toEqual({ allowed: true });
});

// ---- 阶段三终审修复 2：批准侧同样受期限约束（fail-closed，规格「过期需新请求」） ----
// submitAnswers 对过期记录是 410，approveItems 修复前却放行——同一时间边界两套语义。
test("记录已过 deadlineAt → approveItems false 且不落盘；恰好到期仍可签发（晚于才过期）", () => {
  // 冻结时钟：恰好到期断言要求两次 serviceNow() 恒等值（真实时钟跨毫秒会抖动假红）
  setClock(() => 1_752_000_000_000);
  const stale = createDecisionRecord({
    planVersion: 3, workspace: "projA", accountId: "da-1",
    origin: { task: "T1", session: "s1", step: "create" }, source: "web" as const,
    deadlineAt: serviceNow() - 3 * 24 * 3600_000, // 超期 3 天
    items: [{ itemId: "i1", kind: "yunxiao.create", title: "父任务", payload: {}, status: "pending" as const }],
  });
  expect(approveItems(stale.id, "da-1", ["i1"], serviceNow())).toBe(false);
  expect(loadDecisionRecord(stale.id)!.approval).toBeNull(); // 不落盘
  // 恰好到期（now === deadlineAt）仍有效，与 submitAnswers 边界语义一致
  const edge = createDecisionRecord({
    planVersion: 3, workspace: "projA", accountId: "da-1",
    origin: { task: "T1", session: "s1", step: "create" }, source: "web" as const,
    deadlineAt: serviceNow(),
    items: [{ itemId: "i1", kind: "yunxiao.create", title: "父任务", payload: {}, status: "pending" as const }],
  });
  expect(approveItems(edge.id, "da-1", ["i1"], serviceNow())).toBe(true);
  setClock(() => Date.now()); // 复原（beforeEach 每用例重钉，防御不泄漏给后续用例）
});

// ---- 阶段三终审修复 3(b)：显式 itemIds 含 verify/failed 项 → 批准同时重置 pending（恢复路径） ----
// 重批对终态项曾是 no-op（执行器终态 skip、run 409），规格「确认未写入后重新批准」成空文。
// 这是人工显式动作，不违背「绝不自动重发」；隐式缺省清单=全部 pending，天然不含终态项。
test("显式重批 verify/failed 项 → 状态重置 pending；隐式（只批 pending 子集）不触碰终态项", () => {
  const r = rec([
    { itemId: "i1", kind: "yunxiao.create", title: "父任务", payload: {}, status: "verify" },
    { itemId: "i2", kind: "yunxiao.create", title: "子任务", payload: {}, status: "failed" },
  ] as DecisionItem[]);
  expect(approveItems(r.id, "da-1", ["i1", "i2"], serviceNow())).toBe(true);
  const saved = loadDecisionRecord(r.id)!;
  expect(saved.approval?.itemIds).toEqual(["i1", "i2"]); // 签发照常落盘
  expect(saved.items.find((x) => x.itemId === "i1")!.status).toBe("pending"); // verify 重置
  expect(saved.items.find((x) => x.itemId === "i2")!.status).toBe("pending"); // failed 重置
  // 对照：只批 pending 子集（=路由隐式缺省的显式等价）时终态项原样保留
  const r2 = rec([
    { itemId: "i1", kind: "yunxiao.create", title: "父任务", payload: {}, status: "failed" },
    { itemId: "i2", kind: "yunxiao.create", title: "子任务", payload: {}, status: "pending" },
  ] as DecisionItem[]);
  expect(approveItems(r2.id, "da-1", ["i2"], serviceNow())).toBe(true);
  expect(loadDecisionRecord(r2.id)!.items.find((x) => x.itemId === "i1")!.status).toBe("failed");
});
