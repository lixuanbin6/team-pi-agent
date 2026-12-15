// plan-store.test.ts — 计划状态机纯函数（Phase 1 数据层；规格 product/PLAN-CARD-REDESIGN-2026-12-15.md §5.2）
import { describe, expect, test } from "bun:test";
import { newPlan, applyStep, abortPlan, archiveForReplacement, applyParsedText } from "./plan-store";

describe("newPlan", () => {
  test("全 pending、status=active、id 存在", () => {
    const p = newPlan("重做计划卡", ["分析现状", "改样式"], 1000);
    expect(p.status).toBe("active");
    expect(p.steps.map((s) => [s.n, s.status])).toEqual([[1, "pending"], [2, "pending"]]);
    expect(p.id.length).toBeGreaterThan(0);
    expect(p.createdAt).toBe(1000);
    expect(p.updatedAt).toBe(1000);
  });
});

describe("applyStep", () => {
  test("状态流转与 updatedAt 递增", () => {
    const p0 = newPlan("t", ["a", "b"], 1000);
    const p1 = applyStep(p0, 1, "doing", 2000)!;
    expect(p1.steps[0].status).toBe("doing");
    expect(p1.updatedAt).toBe(2000);
    const p2 = applyStep(p1, 1, "done", 3000)!;
    const p3 = applyStep(p2, 2, "done", 4000)!;
    expect(p3.status).toBe("completed"); // 全 done → completed
    expect(applyStep(p0, 9, "done", 5000)).toBeNull(); // 越界 n → null
    const pf = applyStep(p1, 2, "failed", 3500)!;
    expect(pf.status).toBe("failed"); // 任一 failed → failed
  });
});

describe("abortPlan", () => {
  test("active → aborted，步骤状态原样保留（不补勾）", () => {
    const p0 = newPlan("t", ["a", "b"], 1000);
    const p1 = applyStep(p0, 1, "done", 2000)!;
    const p2 = abortPlan(p1, 3000);
    expect(p2.status).toBe("aborted");
    expect(p2.steps.map((s) => s.status)).toEqual(["done", "pending"]);
    expect(p2.updatedAt).toBe(3000);
  });
});

describe("archiveForReplacement", () => {
  test("仅 active → superseded；终态原样", () => {
    expect(archiveForReplacement(newPlan("t", ["a"], 1000), 2000).status).toBe("superseded");
    const done = applyStep(newPlan("t", ["a"], 1000), 1, "done", 1500)!;
    expect(done.status).toBe("completed");
    expect(archiveForReplacement(done, 2000).status).toBe("completed");
  });
});

describe("applyParsedText", () => {
  test("泛化卡忽略 + 显式标记", () => {
    const main = newPlan("主计划", ["a", "b", "c", "d"], 1000);
    // 1 步泛化 done 卡 + 多步 active 主计划 → 忽略（规格修订 2：不再顺带全勾主计划）
    const r1 = applyParsedText(main, { title: "执行计划", steps: [{ text: "执行计划", done: true }] }, 2000)!;
    expect(r1.changed).toBe(false);
    expect(r1.plan.steps.map((s) => s.status)).toEqual(["pending", "pending", "pending", "pending"]);
    // 无主计划时：显式标记生效，未标记的保持 pending（不补勾）
    const r2 = applyParsedText(null, { title: "t", steps: [{ text: "a", done: true }, { text: "b" }] }, 2000)!;
    expect(r2.changed).toBe(true);
    expect(r2.plan.steps.map((s) => s.status)).toEqual(["done", "pending"]);
  });
});

// ---------- IO：HistFile.plans 持久化（任务 2） ----------
import { setPlan, updateStep, markAbortedPlan, getPlanState, applyParsedPlan } from "./plan-store";
import { histFile, readCurrentHist } from "./history";
import { readFileSync, writeFileSync } from "node:fs";
import { appendHist, loadHist } from "./history";

describe("IO", () => {
  test("setPlan → getPlanState round-trip", () => {
    const key = `t__role__1`;
    setPlan(key, "重做计划卡", ["a", "b"]);
    const s = getPlanState(key);
    expect(s.active!.title).toBe("重做计划卡");
    expect(s.history.length).toBe(1);
  });

  test("取代归档 + marker 行落盘", () => {
    const key = `t__role__2`;
    setPlan(key, "第一版", ["a", "b"]); // 2 步：只 done 1 步仍 active → 被 取代 时才归为 superseded
    updateStep(key, 1, "done");
    setPlan(key, "第二版", ["c"]);
    const s = getPlanState(key);
    expect(s.active!.title).toBe("第二版");
    expect(s.history[0].status).toBe("superseded");
    expect(s.history[0].steps[0].status).toBe("done"); // 真实进度保留
    const markers = loadHist(key).filter((m) => m.role === "plan");
    expect(markers.length).toBe(1); // 仅归档时落 marker
    const parsed = JSON.parse(markers[0].text);
    expect(parsed).toMatchObject({ title: "第一版", status: "superseded", done: 1, total: 2 });
    expect(parsed.planId.length).toBeGreaterThan(0);
  });

  test("取代归档：终态旧计划保持原状态（completed 不改 superseded）", () => {
    const key = `t__role__6`;
    setPlan(key, "一", ["a"]);
    updateStep(key, 1, "done"); // 1 步全 done → completed
    setPlan(key, "二", ["c"]);
    expect(getPlanState(key).history[0].status).toBe("completed");
  });

  test("markAborted 持久化", () => {
    const key = `t__role__3`;
    setPlan(key, "t", ["a"]);
    markAbortedPlan(key);
    expect(getPlanState(key).active!.status).toBe("aborted");
  });

  test("updateStep：无 active → null；越界 → null", () => {
    expect(updateStep(`t__role__empty`, 1, "done")).toBeNull();
    const key = `t__role__5`;
    setPlan(key, "t", ["a", "b"]);
    expect(updateStep(key, 9, "done")).toBeNull();
  });

  test("旧文件无 plans 字段 → { active: null, history: [] }", () => {
    const key = `t__role__4`;
    appendHist(key, "user", "普通消息");
    const s = getPlanState(key);
    expect(s.active).toBeNull();
    expect(s.history).toEqual([]);
  });
});

describe("IO applyParsedPlan（任务 4：降级合并落盘）", () => {
  test("无槽位新建 / 同形状原位更新 / 不同卡归档 / 泛化卡忽略", () => {
    const key = `t__role__7`;
    // 无槽位：新建，显式标记生效
    const r1 = applyParsedPlan(key, { title: "t", steps: [{ text: "a", done: true }, { text: "b" }] })!;
    expect(r1.changed).toBe(true);
    expect(getPlanState(key).active!.steps[0].status).toBe("done");
    const before = getPlanState(key).active!;
    // 同形状：原位更新（槽位 id 不变），全 done → completed
    const r2 = applyParsedPlan(key, { title: "t", steps: [{ text: "a", done: true }, { text: "b", done: true }] })!;
    expect(r2.changed).toBe(true);
    expect(r2.plan.id).toBe(before.id);
    expect(getPlanState(key).active!.status).toBe("completed");
    // 不同卡：归档旧槽位（completed 终态原样）+ 新建，marker 落盘（新卡须多步，否则撞泛化卡忽略规则）
    const r3 = applyParsedPlan(key, { title: "新卡", steps: [{ text: "c" }, { text: "d" }] })!;
    expect(r3.changed).toBe(true);
    const s = getPlanState(key);
    expect(s.active!.title).toBe("新卡");
    expect(s.history[0].id).toBe(before.id);
    expect(s.history[0].status).toBe("completed");
    expect(loadHist(key).some((m) => m.role === "plan")).toBe(true);
    // 泛化卡：多步主计划在 → 忽略不落盘
    const r4 = applyParsedPlan(key, { title: "收尾", steps: [{ text: "收尾", done: true }] })!;
    expect(r4!.changed).toBe(false);
    expect(getPlanState(key).active!.title).toBe("新卡");
  });
});

describe("审查修复轮（Important #1/#4）", () => {
  test("历史文件损坏时写路径拒绝（不静默覆盖丢消息）", () => {
    const key = `t__fix__1`;
    setPlan(key, "正常", ["a"]);
    const cur = readCurrentHist(key)!;
    // 直接把文件写坏（模拟强退半写）
    writeFileSync(histFile(key, cur.seq), "{ broken json!!");
    let threw = "";
    try { setPlan(key, "覆盖尝试", ["b"]); } catch (e: any) { threw = e.message; }
    expect(threw).toContain("损坏");
    // 文件保持损坏原样（未被覆盖）
    expect(readFileSync(histFile(key, cur.seq), "utf8")).toContain("broken json!!");
  });
  test("applyStep：done 为吸收态（done→pending/doing 拒绝），failed 可显式更正为 done", () => {
    const p0 = newPlan("t", ["a", "b"], 1000);
    const p1 = applyStep(p0, 1, "done", 2000)!;
    expect(applyStep(p1, 1, "pending", 3000)).toBeNull(); // done 吸收：回退拒绝
    expect(applyStep(p1, 1, "doing", 3000)).toBeNull();
    const p2 = applyStep(p1, 2, "failed", 3000)!;
    expect(p2.status).toBe("failed");
    const p3 = applyStep(p2, 2, "done", 4000)!; // failed 显式更正允许
    expect(p3.status).toBe("completed");
  });
  test("applyParsedText 同形状合并：不回退已 done 步骤（降级重复/乱序上报不抖动）", () => {
    const cur = newPlan("t", ["a", "b"], 1000);
    const withDone = applyStep(cur, 1, "done", 2000)!;
    const r = applyParsedText(withDone, { title: "t", steps: [{ text: "a" }, { text: "b", done: true }] }, 3000)!;
    expect(r.changed).toBe(true);
    expect(r.plan.steps[0].status).toBe("done"); // 降级未标 done，但已 done 不回退
    expect(r.plan.steps[1].status).toBe("done");
  });
});
