// bug-flow.test.ts — G-2 缺陷修复快车道（bug 档）：阶段分流（resolveStage kind=bug）+ gate 继承语义。
// 纯函数测试，不碰状态机与 HTTP。原则：bug 档只换阶段指令（role/prompt 可覆盖、auto 缺省沿用主配置、
// gate 不进覆盖面），状态机结构与自动性缺省不变；cfg.bug 缺失 / 旧 workflow.json 行为完全不变（向后兼容）。
import { describe, expect, test } from "bun:test";
import { resolveStage, WORKFLOW, type StageCfg } from "./core/workflow";

const demand: StageCfg = { role: "developer", auto: false, prompt: "需求指令" };
const bugCfg: StageCfg = { role: "developer", auto: false, prompt: "需求指令", bug: { prompt: "缺陷修复指令" } };

describe("resolveStage: kind=bug 分流（G-2）", () => {
  test("bug 票 + bug 节：换 prompt，role/auto 沿用主配置（覆盖节缺的字段回落主配置）", () => {
    expect(resolveStage("bug", bugCfg)).toEqual({ role: "developer", prompt: "缺陷修复指令", auto: false });
    // 覆盖节可只给其一
    expect(resolveStage("bug", { role: "developer", prompt: "主指令", auto: true, bug: { role: "fixer" } }))
      .toEqual({ role: "fixer", prompt: "主指令", auto: true });
    expect(resolveStage("bug", { role: "developer", auto: false, bug: { prompt: "只换指令" } }))
      .toEqual({ role: "developer", prompt: "只换指令", auto: false });
  });
  test("bug.auto 显式覆盖生效；缺省沿用主配置（bug 档不动状态机自动性）", () => {
    expect(resolveStage("bug", { role: "developer", auto: false, bug: { prompt: "x", auto: true } }).auto).toBe(true);
    expect(resolveStage("bug", { role: "developer", auto: true, bug: { prompt: "x" } }).auto).toBe(true);
    expect(resolveStage("bug", { role: "developer", auto: false, bug: { prompt: "x" } }).auto).toBe(false);
  });
  test("cfg.bug 缺失回落主配置（旧 workflow.json 无 bug 节不能炸）", () => {
    expect(resolveStage("bug", demand)).toEqual({ role: "developer", prompt: "需求指令", auto: false });
    expect(resolveStage("bug", { role: "developer" })).toEqual({ role: "developer", prompt: undefined, auto: undefined });
  });
  test("requirement/缺省票不受 bug 节影响（既有行为不变）", () => {
    expect(resolveStage(undefined, bugCfg)).toEqual({ role: "developer", prompt: "需求指令", auto: false });
    expect(resolveStage("requirement", bugCfg)).toEqual({ role: "developer", prompt: "需求指令", auto: false });
  });
  test("risk 优先于 bug：bug 节不得劫持 risk 票（risk/bug 互斥，此为防御误配的短路序保证）", () => {
    const both: StageCfg = { role: "developer", prompt: "主指令", risk: { role: "riskbot", prompt: "风险指令" }, bug: { prompt: "缺陷指令" } };
    expect(resolveStage("risk", both)).toEqual({ role: "riskbot", prompt: "风险指令", auto: true });
    // risk 票无 risk 节 → 落主配置，bug 节也不生效（同旧风险票回落语义）
    expect(resolveStage("risk", { role: "developer", prompt: "主指令", bug: { prompt: "缺陷指令" } }))
      .toEqual({ role: "developer", prompt: "主指令", auto: undefined });
  });
  test("四层短路顺序 risk > bug > light > frontend：bug 票带 light/frontend 档时 bug 节优先", () => {
    const all: StageCfg = { role: "developer", prompt: "主指令", bug: { prompt: "缺陷指令" }, light: { prompt: "轻量指令" }, frontend: { prompt: "前端指令" } };
    expect(resolveStage("bug", all, "light", "frontend")).toEqual({ role: "developer", prompt: "缺陷指令", auto: undefined });
  });
  test("bug 票在旧配置（无 bug 节）下正常落后续分流：light/frontend 分档照常生效", () => {
    expect(resolveStage("bug", { role: "developer", prompt: "主指令", light: { prompt: "轻量指令" } }, "light"))
      .toEqual({ role: "developer", prompt: "轻量指令", auto: undefined });
    expect(resolveStage("bug", { role: "developer", prompt: "主指令", frontend: { role: "fe-developer", prompt: "前端指令" } }, undefined, "frontend"))
      .toEqual({ role: "fe-developer", prompt: "前端指令", auto: undefined });
    expect(resolveStage("bug", { role: "developer", prompt: "主指令" }, undefined, "backend"))
      .toEqual({ role: "developer", prompt: "主指令", auto: undefined });
  });
});

describe("bug 档 gate 语义：覆盖节不含 gate，机器闸/人工闸继承主配置", () => {
  test("resolveStage 输出键集恒为 role/prompt/auto——覆盖节无法改闸（advance 直读主配置 cfg.gate）", () => {
    expect(Object.keys(resolveStage("bug", bugCfg)).sort()).toEqual(["auto", "prompt", "role"]);
    expect(Object.keys(resolveStage("bug", { role: "d", bug: { role: "fixer", prompt: "x", auto: true } })).sort()).toEqual(["auto", "prompt", "role"]);
  });
  test("done/testing 的机器闸字段在主配置上：bug 票分流后闸值不变（review-pass / test-pass）", () => {
    // 夹具与生产 workflow.json 的 done/testing 都配这两个闸；bug 节只换 prompt，闸继承主配置
    expect(WORKFLOW.done.gate).toBe("review-pass");
    expect(WORKFLOW.testing.gate).toBe("test-pass");
    const doneEff = resolveStage("bug", WORKFLOW.done);
    expect(doneEff.role).toBe(WORKFLOW.done.role); // bug 节不覆盖 role → 继承 done 默认（审查者）
    expect(doneEff.auto).toBe(WORKFLOW.done.auto); // 自动性沿用主配置 → 审查照常自动跑、verdict FAIL 时不前移
  });
  test("developing 门控：bug 节不覆盖 role → bug 票 developing 绑定主配置 developer（门控按分流后绑定判）", () => {
    const devEff = resolveStage("bug", WORKFLOW.developing);
    expect(devEff.role).toBe(WORKFLOW.developing.role); // 夹具=explorer、生产=developer——绑定关系继承主配置
    expect(devEff.auto).toBe(WORKFLOW.developing.auto); // 非自动阶段语义不变（bug 票开发期同样人工推进）
  });
});
