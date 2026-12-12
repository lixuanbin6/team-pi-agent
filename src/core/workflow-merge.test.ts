// workflow-merge.test.ts — TODO-v6.2 #1 项目级 workflow 覆盖：deepMergeWorkflow 纯函数 + getWorkflowFor（mtime 缓存）
// 目录隔离：PI_WORKFLOWS_ROOT 由 bunfig preload 指到临时目录（workflow.json/roles.json 为最小夹具），不读不写生产文件。
import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WORKFLOW, deepMergeWorkflow, getWorkflowFor, type StageCfg } from "./workflow";

const WF_ROOT = process.env.PI_WORKFLOWS_ROOT!;

describe("deepMergeWorkflow（纯函数：项目覆盖全局）", () => {
  const base = {
    picked: { role: "explorer", auto: true },
    developing: { role: "explorer", auto: false, risk: { role: "riskbot", prompt: "全量排查", auto: true }, prompt: "全局开发指令" },
  } as unknown as Record<string, unknown>;

  test("标量覆盖 + 对象递归（未覆盖字段保留全局）", () => {
    const out = deepMergeWorkflow(base, { developing: { prompt: "项目专用指令", risk: { prompt: "项目风险清单" } } });
    expect((out.developing as StageCfg).prompt).toBe("项目专用指令");
    expect((out.developing as StageCfg).role).toBe("explorer"); // 未覆盖 → 保留全局
    expect((out.developing as any).risk.prompt).toBe("项目风险清单");
    expect((out.developing as any).risk.role).toBe("riskbot");
    expect((out.picked as StageCfg).role).toBe("explorer");
  });

  test("数组整体替换（覆盖直觉；阶段配置暂无数组字段，防“保留全局尾部”式潜伏雷）", () => {
    const b = { k: [{ a: 1, b: 2 }, "keep", { c: 3 }] };
    const out = deepMergeWorkflow(b, { k: [{ a: 9 }] }) as any;
    expect(out.k).toEqual([{ a: 9 }]); // 不与全局尾部拼接
    const out2 = deepMergeWorkflow(b, { k: ["x", "y"] }) as any;
    expect(out2.k).toEqual(["x", "y"]);
  });

  test("纯度：不改任何入参", () => {
    const b = JSON.parse(JSON.stringify(base));
    const v = { developing: { prompt: "x", risk: { prompt: "y" } } };
    deepMergeWorkflow(base, v);
    expect(base).toEqual(b);
    expect(v).toEqual({ developing: { prompt: "x", risk: { prompt: "y" } } });
  });
});

describe("getWorkflowFor（无覆盖 = 全局原样；有覆盖 = 深合并 + mtime 缓存）", () => {
  const proj = `wf-merge-${Date.now()}`;
  const dir = join(WF_ROOT, "projects", proj);
  const file = join(dir, "workflow.json");

  test("无项目 / 项目无覆盖文件 → 返回全局同一引用（行为不变）", () => {
    expect(getWorkflowFor(undefined)).toBe(WORKFLOW);
    expect(getWorkflowFor(proj)).toBe(WORKFLOW); // 尚未建覆盖文件
  });

  test("有覆盖文件 → 深合并生效；mtime 未变走缓存（同一引用）；mtime 变了重合并", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ developing: { prompt: "项目开发指令", auto: true } }));
    const t0 = new Date(1_700_000_000_000);
    utimesSync(file, t0, t0);
    const wf1 = getWorkflowFor(proj);
    expect((wf1.developing as StageCfg).prompt).toBe("项目开发指令");
    expect((wf1.developing as StageCfg).role).toBe("explorer"); // 全局 role 保留
    expect(wf1.picked).toBe(WORKFLOW.picked); // 未覆盖阶段与全局共享引用（深度不变）
    expect(getWorkflowFor(proj)).toBe(wf1); // mtime 未变 → 缓存命中

    writeFileSync(file, JSON.stringify({ developing: { prompt: "改过的指令" } }));
    const t1 = new Date(1_700_000_005_000);
    utimesSync(file, t1, t1);
    const wf2 = getWorkflowFor(proj);
    expect(wf2).not.toBe(wf1); // mtime 变了 → 重新合并
    expect((wf2.developing as StageCfg).prompt).toBe("改过的指令");
    expect(getWorkflowFor(proj)).toBe(wf2);

    rmSync(dir, { recursive: true, force: true });
    expect(getWorkflowFor(proj)).toBe(WORKFLOW); // 覆盖文件删除 → 回落全局
  });

  test("带路径分隔符的 project 名防御性回落全局", () => {
    expect(getWorkflowFor("../escape")).toBe(WORKFLOW);
  });

  test("未知顶层键（伪阶段）丢弃不静默：console.error 后不进合并", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ developing: { prompt: "项目指令" }, extra: { role: "someone", auto: true } }));
    const t0 = new Date(1_700_000_010_000);
    utimesSync(file, t0, t0);
    const errs: string[] = [];
    const orig = console.error;
    console.error = (m: unknown) => errs.push(String(m));
    let wf: Record<string, StageCfg>;
    try { wf = getWorkflowFor(proj) as Record<string, StageCfg>; } finally { console.error = orig; }
    expect(errs.join("\n")).toContain("extra"); // 告警含键名
    expect((wf as Record<string, StageCfg>).developing?.prompt).toBe("项目指令"); // 合法键照常生效
    expect((wf as Record<string, unknown>).extra).toBeUndefined(); // 伪阶段键不进结果
    rmSync(dir, { recursive: true, force: true });
  });

  test("坏 JSON 回落全局并 console.error（不静默）", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, "{ not json");
    const t0 = new Date(1_700_000_020_000);
    utimesSync(file, t0, t0);
    const errs: string[] = [];
    const orig = console.error;
    console.error = (m: unknown) => errs.push(String(m));
    try { expect(getWorkflowFor(proj)).toBe(WORKFLOW); } finally { console.error = orig; }
    expect(errs.join("\n")).toContain("解析失败");
    rmSync(dir, { recursive: true, force: true });
  });
});
