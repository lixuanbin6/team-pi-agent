// 风险项工单闭环：阶段分流（resolveStage）+ hotfix 分支名（riskSlug）——纯函数，不碰状态机与 HTTP
import { test, expect } from "bun:test";
import { resolveStage, type StageCfg } from "./core/workflow";
import { riskSlug } from "./core/worktree";

const demand: StageCfg = { role: "developer", auto: false, prompt: "需求指令" };
const riskCfg: StageCfg = { role: "developer", risk: { role: "riskbot", prompt: "风险指令" } };

test("resolveStage: requirement/undefined tickets keep the main config (legacy behaviour)", () => {
  expect(resolveStage(undefined, demand)).toEqual({ role: "developer", prompt: "需求指令", auto: false });
  expect(resolveStage("requirement", demand)).toEqual({ role: "developer", prompt: "需求指令", auto: false });
  // 旧 workflow.json 没有 risk 节 → risk 工单也走主配置（配置缺省 = 行为不变）
  expect(resolveStage("risk", demand)).toEqual({ role: "developer", prompt: "需求指令", auto: false }); // 旧配置无 risk 节 → 不视为机器阶段
});

test("resolveStage: risk kind overrides role and prompt per stage", () => {
  expect(resolveStage("risk", riskCfg)).toEqual({ role: "riskbot", prompt: "风险指令", auto: true }); // risk 节 = 机器阶段
  // 覆盖可以只给其一：缺的字段回落主配置
  expect(resolveStage("risk", { role: "developer", risk: { prompt: "只覆盖指令" } })).toEqual({ role: "developer", prompt: "只覆盖指令", auto: true });
  expect(resolveStage("risk", { role: "developer", risk: { role: "riskbot" } })).toEqual({ role: "riskbot", prompt: undefined, auto: true });
});

test("riskSlug: 修复要点英文（hotfix/{slug}_lixb 的 slug 段），cjk-only alias falls back to fix", () => {
  expect(riskSlug({ alias: "Fix Customer NPE!!! (hot) " })).toBe("fix-customer-npe-hot");
  expect(riskSlug({ alias: "客户动作汇总NPE" })).toBe("npe"); // ≥3 字符的英文缩写保留
  expect(riskSlug({ alias: "Abc Def Ghi" })).toBe("abc-def-ghi"); // ≥3 字符片段拼接
  expect(riskSlug({ alias: "x".repeat(100) }).length).toBeLessThanOrEqual(40);
  expect(riskSlug({})).toBe("fix");
  expect(riskSlug({ alias: "客户动作汇总" })).toBe("fix"); // 纯中文 → fix
});

test("resolveStage: risk.auto=false (done gate) is honoured as human gate", () => {
  const doneRisk: StageCfg = { role: "reviewer", auto: true, gate: "review-pass", risk: { role: "reviewer", auto: false } };
  const r = resolveStage("risk", doneRisk);
  expect(r).toEqual({ role: "reviewer", prompt: undefined, auto: false }); // 定性确认 = 人工闸门，不再自动跑 reviewer
  // 未显式给的 risk 阶段仍视为机器阶段
  expect(resolveStage("risk", { role: "developer", risk: { role: "riskbot", prompt: "x" } }).auto).toBe(true);
});
