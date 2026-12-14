// decision-board.test.ts — 十态推导与列表查询（统一决策阶段二·任务 2）
//
// 用例组织：①十态逐一命中（各态一条记录 + STATE_LABEL 中文一致）；②固定优先级
// （撤销→失败→待核实→完成→失效→执行中→部分完成→已批准未执行→已答→待答，高优先
// 压过低优先的交叉用例）；③边界语义（恰好到期不算过期，与 submitAnswers /
// checkActionAllowed 的严格 > 对齐）；④listDecisions/listSessionDecisions：
// 半截 JSON 免疫、tmp 中间文件免疫、输出 {...record, state}、排序（无 deadline
// 最前 + deadlineAt 升序）、按 origin.session 过滤。
//
// deriveDecisionState 是纯函数：测试直接传固定 now，不经 setClock；list 系列
// 内部用 serviceNow() 推导，故 beforeEach 固定服务时钟使推导确定性。
import { describe, test, expect, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
  setClock,
} from "./decision-store";
import { deriveDecisionState, listDecisions, listSessionDecisions, STATE_LABEL } from "./decision-board";
import { DECISION_DIR } from "./paths";

const NOW = 1_000_000; // 固定服务时钟基准（list 系列内部 serviceNow() 即此值）

beforeEach(() => {
  process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-"));
  setClock(() => NOW);
});

const item = (id: string, status: "pending" | "claimed" | "done" | "failed" | "verify" | "skipped" = "pending") => ({
  itemId: id,
  kind: "yunxiao.create",
  title: `项${id}`,
  payload: {},
  status,
});
const minInput = (overrides: Record<string, unknown> = {}) => ({
  planVersion: 3,
  workspace: "projA",
  accountId: "da-1",
  origin: { task: "T1", session: "s1", step: "create" },
  source: "web" as const,
  deadlineAt: NOW + 48 * 3600_000,
  items: [item("i1")],
  ...overrides,
});
/** 直接经 store 层 setApproval 种子化批准（绕过 authz 的账号/名单核验，与 decision-authz.test.ts 惯例一致） */
const seedApproval = (id: string, itemIds: string[], at = NOW, ttl = 30 * 60_000) =>
  setApproval(id, { by: "da-1", at, itemIds: [...itemIds], expiresAt: at + ttl });

describe("十态逐一命中（state 与 STATE_LABEL 中文一致）", () => {
  test("待答：新记录无任何进展", () => {
    const r = createDecisionRecord(minInput());
    const state = deriveDecisionState(loadRec(r.id), NOW);
    expect(state).toBe("pending");
    expect(STATE_LABEL[state]).toBe("待答");
  });
  test("已答：有 answers 且无 approval（含 items 为空的 question 记录）", () => {
    const r = createDecisionRecord(minInput({ items: [] })); // kind:"question" 记录形态
    expect(submitAnswers(r.id, "user", { q1: "好的" })).toEqual({ ok: true });
    const state = deriveDecisionState(loadRec(r.id), NOW);
    expect(state).toBe("answered");
    expect(STATE_LABEL[state]).toBe("已答");
  });
  test("已批准未执行：approval 存在且全部批准项 pending", () => {
    const r = createDecisionRecord(minInput());
    seedApproval(r.id, ["i1"]);
    const state = deriveDecisionState(loadRec(r.id), NOW);
    expect(state).toBe("approved");
    expect(STATE_LABEL[state]).toBe("已批准未执行");
  });
  test("部分完成：部分批准项 done、批准项未全终态", () => {
    const r = createDecisionRecord(minInput({ items: [item("i1"), item("i2")] }));
    seedApproval(r.id, ["i1", "i2"]);
    setItemStatus(r.id, "i1", "done");
    const state = deriveDecisionState(loadRec(r.id), NOW);
    expect(state).toBe("partial");
    expect(STATE_LABEL[state]).toBe("部分完成");
  });
  test("执行中：任一批准项 claimed", () => {
    const r = createDecisionRecord(minInput());
    seedApproval(r.id, ["i1"]);
    setItemStatus(r.id, "i1", "claimed");
    const state = deriveDecisionState(loadRec(r.id), NOW);
    expect(state).toBe("executing");
    expect(STATE_LABEL[state]).toBe("执行中");
  });
  test("失效·分支一：now>deadlineAt 且无 answers", () => {
    const r = createDecisionRecord(minInput({ deadlineAt: NOW - 1 }));
    const state = deriveDecisionState(loadRec(r.id), NOW);
    expect(state).toBe("expired");
    expect(STATE_LABEL[state]).toBe("失效");
  });
  test("失效·分支二：approval 存在、now>approval.expiresAt 且批准项未全终态", () => {
    const r = createDecisionRecord(minInput());
    seedApproval(r.id, ["i1"], NOW - 30 * 60_000 - 1); // expiresAt = NOW - 1，已过期
    const state = deriveDecisionState(loadRec(r.id), NOW);
    expect(state).toBe("expired");
    expect(STATE_LABEL[state]).toBe("失效");
  });
  test("完成：items 非空且全部 ∈{done,skipped}（done 与 skipped 混合也算）", () => {
    const r = createDecisionRecord(minInput({ items: [item("i1"), item("i2")] }));
    setItemStatus(r.id, "i1", "done");
    setItemStatus(r.id, "i2", "skipped");
    const state = deriveDecisionState(loadRec(r.id), NOW);
    expect(state).toBe("done");
    expect(STATE_LABEL[state]).toBe("完成");
  });
  test("待核实：任一 item verify；resumeFlag manual 同样命中（两条子路径）", () => {
    const a = createDecisionRecord(minInput());
    setItemStatus(a.id, "i1", "verify");
    expect(deriveDecisionState(loadRec(a.id), NOW)).toBe("verify");
    const b = createDecisionRecord(minInput());
    setResumeFlag(b.id, "manual");
    expect(deriveDecisionState(loadRec(b.id), NOW)).toBe("verify");
    expect(STATE_LABEL.verify).toBe("待核实");
  });
  test("失败：任一 item failed", () => {
    const r = createDecisionRecord(minInput());
    setItemStatus(r.id, "i1", "failed");
    const state = deriveDecisionState(loadRec(r.id), NOW);
    expect(state).toBe("failed");
    expect(STATE_LABEL[state]).toBe("失败");
  });
  test("撤销：record.cancelled 存在", () => {
    const r = createDecisionRecord(minInput());
    cancelDecision(r.id, "user", "card-dismissed");
    const state = deriveDecisionState(loadRec(r.id), NOW);
    expect(state).toBe("cancelled");
    expect(STATE_LABEL[state]).toBe("撤销");
  });
  test("STATE_LABEL 覆盖全部十态且中文映射逐字一致", () => {
    expect(STATE_LABEL).toEqual({
      cancelled: "撤销",
      failed: "失败",
      verify: "待核实",
      done: "完成",
      expired: "失效",
      executing: "执行中",
      partial: "部分完成",
      approved: "已批准未执行",
      answered: "已答",
      pending: "待答",
    });
  });
});

describe("固定优先级：高优先压过低优先", () => {
  test("撤销压过完成：已取消但 items 全 done → cancelled（固定顺序撤销最高）", () => {
    const r = createDecisionRecord(minInput());
    setItemStatus(r.id, "i1", "done");
    cancelDecision(r.id, "user", "card-dismissed");
    expect(deriveDecisionState(loadRec(r.id), NOW)).toBe("cancelled");
  });
  test("撤销压过执行中：已取消且批准项 claimed → cancelled", () => {
    const r = createDecisionRecord(minInput());
    seedApproval(r.id, ["i1"]);
    setItemStatus(r.id, "i1", "claimed");
    cancelDecision(r.id, "user", "card-dismissed");
    expect(deriveDecisionState(loadRec(r.id), NOW)).toBe("cancelled");
  });
  test("失败压过已答：已答但任一 item failed → failed", () => {
    const r = createDecisionRecord(minInput());
    submitAnswers(r.id, "user", { q1: "好的" });
    setItemStatus(r.id, "i1", "failed");
    expect(deriveDecisionState(loadRec(r.id), NOW)).toBe("failed");
  });
  test("待核实压过完成：done 与 verify 混合 → verify（完成要求全部 ∈{done,skipped}）", () => {
    const r = createDecisionRecord(minInput({ items: [item("i1"), item("i2")] }));
    setItemStatus(r.id, "i1", "done");
    setItemStatus(r.id, "i2", "verify");
    expect(deriveDecisionState(loadRec(r.id), NOW)).toBe("verify");
  });
  test("待核实（manual）压过已答：已答但 resumeFlag manual → verify", () => {
    const r = createDecisionRecord(minInput());
    submitAnswers(r.id, "user", { q1: "好的" });
    setResumeFlag(r.id, "manual");
    expect(deriveDecisionState(loadRec(r.id), NOW)).toBe("verify");
  });
  test("失效压过执行中：批准已过期且批准项 claimed → expired", () => {
    const r = createDecisionRecord(minInput());
    seedApproval(r.id, ["i1"], NOW - 30 * 60_000 - 1); // expiresAt = NOW - 1，已过期
    setItemStatus(r.id, "i1", "claimed");
    expect(deriveDecisionState(loadRec(r.id), NOW)).toBe("expired");
  });
  test("已批准未执行压过已答：先答后批、批准项全 pending → approved", () => {
    const r = createDecisionRecord(minInput());
    submitAnswers(r.id, "user", { q1: "好的" });
    seedApproval(r.id, ["i1"]);
    expect(deriveDecisionState(loadRec(r.id), NOW)).toBe("approved");
  });
});

describe("边界语义：恰好到期不算过期（严格 >，与 submitAnswers/checkActionAllowed 对齐）", () => {
  test("now === deadlineAt 且无 answers → 待答（非失效）", () => {
    const r = createDecisionRecord(minInput({ deadlineAt: NOW }));
    expect(deriveDecisionState(loadRec(r.id), NOW)).toBe("pending");
  });
  test("now === approval.expiresAt 且批准项 pending → 已批准未执行（非失效）", () => {
    const r = createDecisionRecord(minInput());
    seedApproval(r.id, ["i1"], NOW - 30 * 60_000); // expiresAt 恰为 NOW
    expect(deriveDecisionState(loadRec(r.id), NOW)).toBe("approved");
  });
});

describe("listDecisions / listSessionDecisions", () => {
  test("输出 {...record, state}，与盘上记录逐字段一致并带推导态", () => {
    const r = createDecisionRecord(minInput());
    const list = listDecisions();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ ...r, state: "pending" });
    expect(list[0].deadlineAt).toBe(r.deadlineAt);
    expect(list[0].origin).toEqual(r.origin);
  });
  test("半截 JSON 跳过不抛错；tmp 中间文件（非 .json）同样免疫", () => {
    const keep = createDecisionRecord(minInput());
    mkdirSync(join(DECISION_DIR(), "records"), { recursive: true });
    writeFileSync(join(DECISION_DIR(), "records", "dc-bad.json"), '{"id":"dc-bad","planVer'); // 半截
    writeFileSync(join(DECISION_DIR(), "records", "x.json.tmp-abc"), "garbage"); // 写入中间态
    const list = listDecisions();
    expect(list.map((x) => x.id)).toEqual([keep.id]); // 只剩合法记录，不抛错
    expect(list[0].state).toBe("pending");
  });
  test("排序：无 deadline（盘上缺失该键）排最前，其余按 deadlineAt 升序", () => {
    // loadDecisionRecord 只校验 id（宽松读），缺 deadlineAt 键的记录合法加载——
    // 直写夹具钉住防御路径：推导视同无期限（不因此过期），排序置最前
    const c = createDecisionRecord(minInput({ deadlineAt: 0 })); // 最早且合法的 deadline
    const b = createDecisionRecord(minInput({ deadlineAt: NOW + 100 }));
    const a = createDecisionRecord(minInput({ deadlineAt: NOW + 200 }));
    const d = createDecisionRecord(minInput({ deadlineAt: NOW + 300 }));
    const noDlId = "dc-nodl";
    // 直写夹具：合法形状但缺 deadlineAt 键（JSON.stringify 会丢 undefined 键），
    // 不经 createDecisionRecord 以免多出一条真实记录混入列表
    writeFileSync(
      join(DECISION_DIR(), "records", `${noDlId}.json`),
      JSON.stringify({
        id: noDlId, planVersion: 3, workspace: "projA", accountId: "da-1",
        origin: { task: "T1", session: "s1", step: "create" }, source: "web",
        answers: null, approval: null, resumeFlag: "none", items: [item("i1")],
      }),
    );
    expect(listDecisions().map((x) => x.id)).toEqual([noDlId, c.id, b.id, a.id, d.id]);
  });
  test("listDecisions({sessionKey}) 按 origin.session 过滤", () => {
    const inS1 = createDecisionRecord(minInput({ origin: { task: "T1", session: "s1", step: "create" } }));
    const inS2 = createDecisionRecord(minInput({ origin: { task: "T1", session: "s2", step: "create" } }));
    const s1 = listDecisions({ sessionKey: "s1" });
    expect(s1.map((x) => x.id)).toEqual([inS1.id]);
    expect(listDecisions({ sessionKey: "s2" }).map((x) => x.id)).toEqual([inS2.id]);
    expect(listDecisions({ sessionKey: "nope" })).toEqual([]);
  });
  test("listSessionDecisions 是按 origin.session 过滤的便捷封装", () => {
    const inS1 = createDecisionRecord(minInput());
    createDecisionRecord(minInput({ origin: { task: "T1", session: "s2", step: "create" } }));
    expect(listSessionDecisions("s1").map((x) => x.id)).toEqual([inS1.id]);
    expect(listSessionDecisions("s1")).toEqual(listDecisions({ sessionKey: "s1" }));
  });
  test("records/ 目录尚不存在 → 空列表不抛错（与 store 读哲学一致）", () => {
    expect(listDecisions()).toEqual([]);
  });
});

// ---------- 修复循环第 1 轮（控制者三项裁定）：形状损坏的合法 JSON 免疫 ----------
// 宽松读路径（loadDecisionRecord 只校验 id）会加载形状损坏但合法的 JSON：
// items:null / itemIds 非数组 / deadlineAt:null 等。裁定①：derive 入口规整，不抛错；
// 裁定②：畸形空清单 approval 恒落待答（按实际行为钉死）；裁定③：deadlineAt 非法值
// 不参与过期判定（与 sortByDeadline 的 typeof number + isFinite 守卫同口径）。
describe("修复循环第 1 轮：形状损坏记录免疫", () => {
  const writeRaw = (id: string, patch: Record<string, unknown>) => {
    mkdirSync(join(DECISION_DIR(), "records"), { recursive: true });
    writeFileSync(
      join(DECISION_DIR(), "records", `${id}.json`),
      JSON.stringify({
        id, planVersion: 3, workspace: "projA", accountId: "da-1",
        origin: { task: "T1", session: "s1", step: "create" }, source: "web",
        deadlineAt: NOW + 48 * 3600_000, answers: null, approval: null, resumeFlag: "none",
        items: [item("i1")],
        ...patch,
      }),
    );
  };

  test("① items:null 视同空清单（question 形态）：不抛错，未答 → 待答（口径钉死）", () => {
    writeRaw("dc-broken-items", { items: null });
    expect(deriveDecisionState(loadRec("dc-broken-items"), NOW)).toBe("pending");
  });
  test("① approval.itemIds 非数组视同空清单：不抛错 → 待答（与空清单裁定同口径）", () => {
    const r = createDecisionRecord(minInput());
    setApproval(r.id, { by: "da-1", at: NOW, itemIds: "junk" as unknown as string[], expiresAt: NOW + 60_000 });
    expect(deriveDecisionState(loadRec(r.id), NOW)).toBe("pending");
  });
  test("② 畸形空清单 approval 恒落待答（非顺延已答）——按实际行为钉死", () => {
    const r = createDecisionRecord(minInput());
    seedApproval(r.id, []); // 直写 setApproval 可落盘空清单（approveItems 已校验非空）
    expect(deriveDecisionState(loadRec(r.id), NOW)).toBe("pending");
  });
  test("③ deadlineAt:null 非法值不参与过期判定（与排序口径统一）→ 待答 而非 失效", () => {
    writeRaw("dc-broken-dl", { deadlineAt: null });
    expect(deriveDecisionState(loadRec("dc-broken-dl"), NOW)).toBe("pending");
  });
  test("listDecisions 端到端免疫：形状损坏记录不抛错、照常入列且态为待答", () => {
    writeRaw("dc-broken-items", { items: null });
    const ok = createDecisionRecord(minInput());
    const list = listDecisions();
    expect(list.map((x) => x.id)).toEqual(expect.arrayContaining(["dc-broken-items", ok.id]));
    expect(list.find((x) => x.id === "dc-broken-items")?.state).toBe("pending");
  });
});

// ---------- 辅助 ----------
function loadRec(id: string) {
  const rec = loadDecisionRecord(id);
  if (!rec) throw new Error(`测试种子记录 ${id} 读取失败`);
  return rec;
}
