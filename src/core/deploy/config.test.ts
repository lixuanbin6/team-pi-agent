// config.test.ts — deploy.json 读取/目标解析/环境校验/轮询参数（G-1）
// 全部走临时文件（mkdtemp），不读不写运行时 deploy.json。
import { describe, expect, test, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadDeployConfig, resolveDeployTarget, validateDeployEnvironment, pollCfgOf, deployEnvironments,
  clearDeployConfigCache, DEFAULT_POLL_INTERVAL_MS, DEFAULT_POLL_TIMEOUT_MS,
} from "./config";

const dir = mkdtempSync(join(tmpdir(), "deploy-cfg-"));
let seq = 0;
const writeCfg = (cfg: unknown): string => {
  const file = join(dir, `deploy-${++seq}.json`);
  writeFileSync(file, typeof cfg === "string" ? cfg : JSON.stringify(cfg));
  return file;
};
afterAll(() => { clearDeployConfigCache(); rmSync(dir, { recursive: true, force: true }); });

describe("loadDeployConfig", () => {
  test("文件不存在 → null（= 未启用发布编排，行为同现状）", () => {
    expect(loadDeployConfig(join(dir, "nope.json"))).toBeNull();
  });
  test("没写 adapter / adapter 为空串 → null", () => {
    expect(loadDeployConfig(writeCfg({ targets: { "*": { target: "x" } } }))).toBeNull();
    expect(loadDeployConfig(writeCfg({ adapter: "   " }))).toBeNull();
  });
  test("坏 JSON → null 且不抛错（发布是增强项，不能因配置笔误卡死 deployed 闸门）", () => {
    expect(loadDeployConfig(writeCfg("{ 这不是 JSON"))).toBeNull();
  });
  test("正常配置原样读回（adapter/targets/options 都在）", () => {
    const cfg = loadDeployConfig(writeCfg({ adapter: "fake", targets: { "*": { target: "job-x" } }, options: { envParam: "env" } }));
    expect(cfg?.adapter).toBe("fake");
    expect(cfg?.options?.envParam).toBe("env");
  });
});

describe("resolveDeployTarget", () => {
  const cfg = {
    adapter: "fake",
    environments: [{ id: "prestg", label: "测试" }, { id: "prestg2", label: "测试2", params: { cluster: "c2" } }],
    targets: { "proj-a": { target: "job-a", params: { branch: "origin/main" } }, "*": "job-default" },
  };

  test("按 project 命中映射；参数带出", () => {
    expect(resolveDeployTarget(cfg, "proj-a")).toEqual({ id: "job-a", params: { branch: "origin/main" } });
  });
  test("未命中的 project 回落 \"*\" 兜底；字符串简写等价于 {target}", () => {
    expect(resolveDeployTarget(cfg, "proj-b")).toEqual({ id: "job-default" });
  });
  test("环境参数合并进目标参数（环境覆盖目标：人拍板优先于配置缺省）", () => {
    expect(resolveDeployTarget(cfg, "proj-a", "prestg2")).toEqual({ id: "job-a", params: { branch: "origin/main", cluster: "c2" } });
  });
  test("无映射且无兜底 → null（该票不触发发布）", () => {
    expect(resolveDeployTarget({ adapter: "fake", targets: {} }, "proj-a")).toBeNull();
    expect(resolveDeployTarget(null, "proj-a")).toBeNull();
  });
  test("target 空串 / 目标项缺 target → null（配置半截不触发空目标发布）", () => {
    expect(resolveDeployTarget({ adapter: "fake", targets: { "*": { target: "  " } } }, "p")).toBeNull();
    expect(resolveDeployTarget({ adapter: "fake", targets: { "*": {} as any } }, "p")).toBeNull();
  });
});

describe("环境校验与清单", () => {
  const cfg = { adapter: "fake", environments: [{ id: "prestg", label: "测试" }, { id: "prestg2" }] };

  test("deployEnvironments 过滤空 id 项并保留 label", () => {
    expect(deployEnvironments({ adapter: "x", environments: [{ id: "a" }, { id: "" } as any, { id: "b", label: "B" }] }))
      .toEqual([{ id: "a" }, { id: "b", label: "B" }]);
    expect(deployEnvironments(null)).toEqual([]);
  });
  test("配置了清单：未知环境 → 拒绝（挡在状态变更之前）", () => {
    expect(validateDeployEnvironment(cfg, "prestg").ok).toBe(true);
    const bad = validateDeployEnvironment(cfg, "prod-x");
    expect(bad.ok).toBe(false);
    expect(bad.ok === false && bad.error).toMatch(/未知部署环境/);
  });
  test("未配置环境清单 / 未选环境 → 一律放行（v1 允许配置方自由扩展）", () => {
    expect(validateDeployEnvironment({ adapter: "fake" }, "whatever").ok).toBe(true);
    expect(validateDeployEnvironment(cfg, undefined).ok).toBe(true);
  });
});

describe("pollCfgOf", () => {
  test("缺省值：10s 间隔 / 30min 超时", () => {
    expect(pollCfgOf(null)).toEqual({ intervalMs: DEFAULT_POLL_INTERVAL_MS, timeoutMs: DEFAULT_POLL_TIMEOUT_MS });
  });
  test("配置值生效；非法值（0/负/非数）回落缺省——不许把轮询变成死循环", () => {
    expect(pollCfgOf({ adapter: "fake", poll: { intervalMs: 3_000, timeoutMs: 60_000 } })).toEqual({ intervalMs: 3_000, timeoutMs: 60_000 });
    expect(pollCfgOf({ adapter: "fake", poll: { intervalMs: 0, timeoutMs: -1 } })).toEqual({ intervalMs: DEFAULT_POLL_INTERVAL_MS, timeoutMs: DEFAULT_POLL_TIMEOUT_MS });
    expect(pollCfgOf({ adapter: "fake", poll: { intervalMs: "abc" as any } })).toEqual({ intervalMs: DEFAULT_POLL_INTERVAL_MS, timeoutMs: DEFAULT_POLL_TIMEOUT_MS });
  });
});
