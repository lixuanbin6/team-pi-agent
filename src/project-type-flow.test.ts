// project-type-flow.test.ts — project.type 分流（PLAN-FE-BE-WORKFLOW P1/P2）：resolveStage frontend 覆盖节
// + projectTypeOf（workspace.json type 字段）+ 前端机器闸构建证据（frontendBuildEvidence）。
// 纯函数测试为主；projectTypeOf 读写入 preload 隔离目录（PI_WORKFLOWS_ROOT）的 fixture，测试自清理。
// 原则：缺省/旧配置（无 type 字段、无 frontend 覆盖节）行为完全不变（向后兼容）。
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveStage, projectTypeOf, type StageCfg } from "./core/workflow";
import { frontendBuildEvidence } from "./stage-verdict";
import { WF_ROOT } from "./core/paths";

const backendCfg: StageCfg = { role: "developer", auto: false, prompt: "后端指令" };
const feCfg: StageCfg = { role: "developer", auto: false, prompt: "后端指令", frontend: { role: "fe-developer", prompt: "前端指令" } };
const doneCfg: StageCfg = { role: "reviewer", auto: true, gate: "review-pass", prompt: "后端审查指令", frontend: { prompt: "前端审查指令" } };

describe("resolveStage: project.type 分流（frontend 覆盖节）", () => {
  test("backend/缺省（旧票、未配 type）：走主配置，行为不变", () => {
    expect(resolveStage(undefined, feCfg)).toEqual({ role: "developer", prompt: "后端指令", auto: false });
    expect(resolveStage("requirement", feCfg, undefined, "backend")).toEqual({ role: "developer", prompt: "后端指令", auto: false });
    // 旧 workflow.json 没有 frontend 节 → 前端票也走主配置（配置缺省 = 行为不变，向后兼容）
    expect(resolveStage("requirement", backendCfg, undefined, "frontend")).toEqual({ role: "developer", prompt: "后端指令", auto: false });
  });
  test("frontend 票 + frontend 覆盖节：换 role/prompt，auto 沿用主配置（不动状态机自动性）", () => {
    expect(resolveStage("requirement", feCfg, undefined, "frontend")).toEqual({ role: "fe-developer", prompt: "前端指令", auto: false });
    // done 阶段：只换审查指令，role/auto/gate 沿用主配置
    expect(resolveStage("requirement", doneCfg, undefined, "frontend")).toEqual({ role: "reviewer", prompt: "前端审查指令", auto: true });
  });
  test("覆盖节可只给其一：缺的字段回落主配置", () => {
    expect(resolveStage("requirement", { role: "developer", frontend: { prompt: "只换指令" } }, undefined, "frontend"))
      .toEqual({ role: "developer", prompt: "只换指令", auto: undefined });
    expect(resolveStage("requirement", { role: "developer", prompt: "主指令", auto: true, frontend: { role: "fe-developer" } }, undefined, "frontend"))
      .toEqual({ role: "fe-developer", prompt: "主指令", auto: true });
  });
  test("risk 优先于 frontend：风险票无前端语义（排查/定性必须全流程）", () => {
    const both: StageCfg = { role: "developer", risk: { role: "riskbot", prompt: "风险指令" }, frontend: { role: "fe-developer", prompt: "前端指令" } };
    expect(resolveStage("risk", both, undefined, "frontend")).toEqual({ role: "riskbot", prompt: "风险指令", auto: true });
  });
  test("light 优先于 frontend：两类正交属性 v1 不叠加（light 前端票回落主配置，注释已声明）", () => {
    const both: StageCfg = { role: "developer", light: { prompt: "轻量指令" }, frontend: { role: "fe-developer", prompt: "前端指令" } };
    expect(resolveStage("requirement", both, "light", "frontend")).toEqual({ role: "developer", prompt: "轻量指令", auto: undefined });
    expect(resolveStage("requirement", both, "full", "frontend")).toEqual({ role: "fe-developer", prompt: "前端指令", auto: undefined });
  });
});

describe("projectTypeOf：workspace.json type 字段（缺省 backend，读不到降级）", () => {
  const feDir = join(WF_ROOT, "projects", "pt-fe");
  const beDir = join(WF_ROOT, "projects", "pt-be");
  afterAll(() => {
    try { rmSync(feDir, { recursive: true, force: true }); } catch {}
    try { rmSync(beDir, { recursive: true, force: true }); } catch {}
  });
  test("type=frontend 识别为前端；无 type/其他值/项目不存在 → backend（旧行为）", () => {
    mkdirSync(feDir, { recursive: true });
    writeFileSync(join(feDir, "workspace.json"), JSON.stringify({ name: "pt-fe", type: "frontend" }));
    mkdirSync(beDir, { recursive: true });
    writeFileSync(join(beDir, "workspace.json"), JSON.stringify({ name: "pt-be" }));
    expect(projectTypeOf("pt-fe")).toBe("frontend");
    expect(projectTypeOf("pt-be")).toBe("backend");
    expect(projectTypeOf("no-such-project-xyz")).toBe("backend");
    expect(projectTypeOf(undefined)).toBe("backend");
  });
});

describe("frontendBuildEvidence：前端 done 机器闸的构建证据", () => {
  test("vite/uni 构建成功的常见输出形态都算证据", () => {
    expect(frontendBuildEvidence("npm run build-test\n✓ built in 3.24s")).toBe(true);
    expect(frontendBuildEvidence("BUILD SUCCESS")).toBe(true);
    expect(frontendBuildEvidence("构建成功，产物在 dist/")).toBe(true);
    expect(frontendBuildEvidence("编译成功")).toBe(true);
    expect(frontendBuildEvidence("Build complete in 12s")).toBe(true);
  });
  test("只有口供没有构建输出 → 无证据（机器闸降级 FAIL）", () => {
    expect(frontendBuildEvidence("我看过代码，构建应该没问题。\nVERDICT: PASS")).toBe(false);
    expect(frontendBuildEvidence("lint 通过，页面正常")).toBe(false);
    expect(frontendBuildEvidence("")).toBe(false);
  });
});
