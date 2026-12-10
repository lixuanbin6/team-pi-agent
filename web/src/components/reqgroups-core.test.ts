// reqgroups.test.ts — 需求聚合卡纯逻辑单测（bun test；FE-BE P1 聚合卡）
// 覆盖：① related[] 双向连通分组（size>1）② 锚选择（fanout 父 > 入度 > 后端项目）③ 行级状态优先级
// ④ 聚合计数 ⑤ 实时计时器格式化
import { describe, expect, test } from "bun:test";
import { buildReqGroups, fmtElapsed, matchSide, pickAnchor, relatedComponents, rowStatusOf, sidesOf, type FanChildInfo } from "./reqgroups-core";
import type { Ticket } from "../model";

const t = (over: Partial<Ticket> & { id: string }): Ticket => ({
  stage: "picked", updatedAt: "2026-06-01T08:00:00.000Z", ...over,
});

describe("relatedComponents", () => {
  test("双向 related 连成组；孤立票不成组（size>1）", () => {
    const a = t({ id: "BE-1", related: ["FE-1", "FE-2"] });
    const b = t({ id: "FE-1", related: ["BE-1"] });
    const c = t({ id: "FE-2", related: ["BE-1"] });
    const solo = t({ id: "SOLO", related: [] });
    const comps = relatedComponents([a, b, c, solo]);
    expect(comps).toHaveLength(1);
    expect(comps[0].map((x) => x.id).sort()).toEqual(["BE-1", "FE-1", "FE-2"]);
  });

  test("related 指向集合外的票不进组（不在入参内连边）", () => {
    const a = t({ id: "BE-1", related: ["GHOST"] });
    const b = t({ id: "FE-1", related: ["GHOST"] });
    expect(relatedComponents([a, b])).toHaveLength(0); // GHOST 被过滤，两人不成环
  });

  test("链式关联 A-B-C 连成一组（传递性）", () => {
    const comps = relatedComponents([
      t({ id: "A", related: ["B"] }),
      t({ id: "B", related: ["A", "C"] }),
      t({ id: "C", related: ["B"] }),
    ]);
    expect(comps).toHaveLength(1);
    expect(comps[0]).toHaveLength(3);
  });
});

describe("pickAnchor", () => {
  test("fanout 父票优先成为锚", () => {
    const be = t({ id: "BE-1" });
    const fe = t({ id: "FE-1", related: ["BE-1"], fanParent: "BE-1" });
    expect(pickAnchor([be, fe]).id).toBe("BE-1");
  });

  test("无 fanParent 时入度高者胜（后端票微弱优先）", () => {
    const be = t({ id: "BE-1", related: ["FE-1"] });
    const fe = t({ id: "FE-1", project: "hlk-touch-fe", related: ["BE-1", "BE-2"] });
    const fe2 = t({ id: "FE-2", project: "hlk-touch-fe", related: ["BE-1"] });
    // BE-1 入度 2 + 后端 0.5 > FE-1 入度 1
    expect(pickAnchor([be, fe, fe2]).id).toBe("BE-1");
  });

  test("全同分时按 id 字典序（结果稳定）", () => {
    const x = t({ id: "B-票", related: ["A-票"] });
    const y = t({ id: "A-票", related: ["B-票"] });
    expect(pickAnchor([x, y]).id).toBe("A-票");
  });
});

describe("rowStatusOf", () => {
  test("已中断优先：fanout error > busy", () => {
    const tk = t({ id: "X", stage: "developing" });
    const fan: FanChildInfo = { started: true, error: "门控拒绝" };
    expect(rowStatusOf(tk, ["X"], fan).status).toBe("error");
    expect(rowStatusOf(tk, ["X"], fan).fanError).toBe("门控拒绝");
  });

  test("busy 列表命中 = running；deployed = done；其余 idle", () => {
    expect(rowStatusOf(t({ id: "A", stage: "developing" }), ["A"]).status).toBe("running");
    expect(rowStatusOf(t({ id: "B", stage: "deployed" }), []).status).toBe("done");
    expect(rowStatusOf(t({ id: "C", stage: "cased" }), []).status).toBe("idle");
  });

  test("产物 verdict FAIL = error（非 fanout 组的「已中断」来源）", () => {
    const tk = t({ id: "D", stage: "done", artifacts: { done: { verdict: "FAIL" } } });
    expect(rowStatusOf(tk, []).status).toBe("error");
  });

  test("fanout streaming 也算 running", () => {
    expect(rowStatusOf(t({ id: "E" }), [], { streaming: true }).status).toBe("running");
  });
});

describe("buildReqGroups", () => {
  test("组结构：锚行首位 + 聚合计数 + latest", () => {
    const be = t({ id: "BE-9", updatedAt: "2026-06-01T10:00:00.000Z", related: ["FE-9"] });
    const fe = t({ id: "FE-9", stage: "deployed", updatedAt: "2026-06-01T11:00:00.000Z", related: ["BE-9"] });
    const [g] = buildReqGroups([be, fe], []);
    expect(g.anchorId).toBe("BE-9");
    expect(g.rows[0].ticket.id).toBe("BE-9");
    expect(g.rows[0].anchor).toBe(true);
    expect(g.counts).toEqual({ done: 1, running: 0, error: 0, total: 2 });
    expect(g.latest).toBe("2026-06-01T11:00:00.000Z");
  });

  test("busy 计数进 running 徽章", () => {
    const a = t({ id: "BE-1", related: ["FE-1"] });
    const b = t({ id: "FE-1", related: ["BE-1"] });
    const [g] = buildReqGroups([a, b], ["FE-1"]);
    expect(g.counts.running).toBe(1);
    expect(g.rows.find((r) => r.ticket.id === "FE-1")!.status).toBe("running");
  });

  test("fanout 组打标（fanParent===锚）", () => {
    const be = t({ id: "BE-1", related: ["FE-1"] });
    const fe = t({ id: "FE-1", fanParent: "BE-1", related: ["BE-1"] });
    const [g] = buildReqGroups([be, fe]);
    expect(g.fanout).toBe(true);
  });

  test("组间按 latest 倒序（活跃组在上）", () => {
    const a1 = t({ id: "G1-A", updatedAt: "2026-01-01T00:00:00.000Z", related: ["G1-B"] });
    const b1 = t({ id: "G1-B", updatedAt: "2026-01-02T00:00:00.000Z", related: ["G1-A"] });
    const a2 = t({ id: "G2-A", updatedAt: "2026-03-01T00:00:00.000Z", related: ["G2-B"] });
    const b2 = t({ id: "G2-B", updatedAt: "2026-02-01T00:00:00.000Z", related: ["G2-A"] });
    const gs = buildReqGroups([a1, b1, a2, b2]);
    expect(gs[0].anchorId).toBe("G2-A");
    expect(gs[1].anchorId).toBe("G1-A");
  });
});

describe("fmtElapsed", () => {
  test("mm:ss / h:mm:ss / 负值钳 0", () => {
    const base = Date.parse("2026-06-01T08:00:00.000Z");
    expect(fmtElapsed("2026-06-01T08:00:00.000Z", base + 59_000)).toBe("00:59");
    expect(fmtElapsed("2026-06-01T08:00:00.000Z", base + 3661_000)).toBe("1:01:01");
    expect(fmtElapsed("2026-06-01T09:00:00.000Z", base)).toBe("00:00");
  });
});

describe("按端展示/过滤（批次 3 任务 3.2：所属端=project、消费端=consumers）", () => {
  test("sidesOf：票表里出现过的所属端去重字典序", () => {
    expect(sidesOf([t({ id: "A", project: "mini-program" }), t({ id: "B", project: "hlk-touch" }), t({ id: "C", project: "hlk-touch" }), t({ id: "D" })]))
      .toEqual(["hlk-touch", "mini-program"]);
    expect(sidesOf([t({ id: "E" })])).toEqual([]);
  });
  test("matchSide：未选端=全量；所属端同名命中", () => {
    const x = t({ id: "X", project: "hlk-touch" });
    expect(matchSide(x, "")).toBe(true);
    expect(matchSide(x)).toBe(true);
    expect(matchSide(x, "hlk-touch")).toBe(true);
    expect(matchSide(x, "mini-program")).toBe(false);
  });
  test("matchSide：consumers 标注命中（全端通配与 hlk- 短别名互通）；旧票无 consumers 只按 project 过滤", () => {
    const anchor = t({ id: "BE", project: "hlk-be", consumers: ["touch", "mini-program"] });
    expect(matchSide(anchor, "hlk-touch")).toBe(true); // 短别名互通（契约 consumerAliases 同源）
    expect(matchSide(anchor, "mini-program")).toBe(true);
    expect(matchSide(anchor, "hlk-be")).toBe(true); // 所属端同名
    expect(matchSide(anchor, "other")).toBe(false);
    const star = t({ id: "BE2", project: "hlk-be", consumers: ["*"] });
    expect(matchSide(star, "mini-program")).toBe(true); // "*" = 全端
    const legacy = t({ id: "OLD", project: "hlk-touch" }); // 旧票缺 consumers 字段：行为不变（按 project 过滤）
    expect(matchSide(legacy, "hlk-touch")).toBe(true);
    expect(matchSide(legacy, "mini-program")).toBe(false);
  });
});
