// scale-flow.test.ts — G3 工单规模分档（light/full）：阶段分流（resolveStage scale 参数）+ 文档闸豁免条（scaleStageNote）
// 纯函数测试，不碰状态机与 HTTP。设计见 docs/PLAN-AGENT-GOVERNANCE.md G3 节。
// 原则：分档只影响 prompt 指令与文档闸，不动状态机结构与自动性；缺省/旧配置行为完全不变（向后兼容）。
import { describe, expect, test } from "bun:test";
import { resolveStage, scaleStageNote, type StageCfg } from "./core/workflow";

const demand: StageCfg = { role: "developer", auto: false, prompt: "全量指令（建云效父子任务）" };
const lightCfg: StageCfg = { role: "developer", auto: false, prompt: "全量指令", light: { prompt: "轻量指令（确认范围直接实现）" } };

describe("resolveStage: scale 分流", () => {
  test("full/缺省（旧票）：走主配置，行为不变", () => {
    expect(resolveStage(undefined, lightCfg)).toEqual({ role: "developer", prompt: "全量指令", auto: false });
    expect(resolveStage(undefined, demand, "full")).toEqual({ role: "developer", prompt: "全量指令（建云效父子任务）", auto: false });
    // 旧 workflow.json 没有 light 节 → light 票也走主配置（配置缺省 = 行为不变，向后兼容）
    expect(resolveStage(undefined, demand, "light")).toEqual({ role: "developer", prompt: "全量指令（建云效父子任务）", auto: false });
  });
  test("light 票 + light 覆盖节：只换 prompt，role/auto 沿用主配置（不动自动性与状态机）", () => {
    expect(resolveStage(undefined, lightCfg, "light")).toEqual({ role: "developer", prompt: "轻量指令（确认范围直接实现）", auto: false });
    // 覆盖节可只给其一：缺的字段回落主配置
    expect(resolveStage(undefined, { role: "developer", light: { prompt: "只换指令" } }, "light")).toEqual({ role: "developer", prompt: "只换指令", auto: undefined });
    expect(resolveStage(undefined, { role: "developer", prompt: "主指令", auto: true, light: { role: "analyst" } }, "light")).toEqual({ role: "analyst", prompt: "主指令", auto: true });
  });
  test("risk 优先于 light：风险票无轻量语义，分档不生效（排查/定性必须全流程）", () => {
    const both: StageCfg = { role: "developer", risk: { role: "riskbot", prompt: "风险指令" }, light: { prompt: "轻量指令" } };
    expect(resolveStage("risk", both, "light")).toEqual({ role: "riskbot", prompt: "风险指令", auto: true });
    // risk 工单但无 risk 节 → 落主配置（light 节也不生效：风险票身份优先，与旧行为一致走主配置）
    expect(resolveStage("risk", lightCfg, "light")).toEqual({ role: "developer", prompt: "全量指令", auto: false });
  });
});

describe("scaleStageNote: light 档 reviewer 文档一致性豁免条", () => {
  test("light + done → 豁免条；其他阶段/档位 → 空串（不注入）", () => {
    expect(scaleStageNote("light", "done")).toContain("light 档豁免");
    expect(scaleStageNote("light", "done")).toContain("文档一致性不作为 FAIL 判据");
    expect(scaleStageNote("light", "done")).toContain("测试/编译证据要求不变"); // 机器闸不豁免
    expect(scaleStageNote("full", "done")).toBe("");
    expect(scaleStageNote(undefined, "done")).toBe("");
    expect(scaleStageNote("light", "cased")).toBe("");
    expect(scaleStageNote("light", "developing")).toBe("");
  });
});
