// config.test.ts — deploy.json v2 读取/校验/发布块/环境翻译/脱敏（PLAN-DEPLOY-CONFIG-UI 阶段 1）
// 全部走临时文件（mkdtemp），不读不写运行时 deploy.json。
import { describe, expect, test, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadDeployConfig, saveDeployConfig, validateDeployConfigInput, validateDeployEnvironment, pollCfgOf, deployEnvironments,
  validatePublishShape, validatePublishBlock, resolvePublishTarget, translateEnvForAdapter,
  clearDeployConfigCache, DEFAULT_POLL_INTERVAL_MS, DEFAULT_POLL_TIMEOUT_MS, type DeployConfig,
} from "./config";
import { registerDeployAdapter, unregisterDeployAdapter } from "./adapter";
import { maskUserTail, sanitizeOptionsForClient } from "./mask";

const dir = mkdtempSync(join(tmpdir(), "deploy-cfg2-"));
let seq = 0;
const writeCfg = (cfg: unknown): string => {
  const file = join(dir, `deploy-${++seq}.json`);
  writeFileSync(file, typeof cfg === "string" ? cfg : JSON.stringify(cfg));
  return file;
};

// 校验矩阵需要一个已注册适配器（v2 规则：connections.*.adapter 必须在注册表里）
registerDeployAdapter({ name: "fake-ci", deploy: async () => ({ deployId: "x" }), status: async () => ({ state: "success" }) });
afterAll(() => {
  clearDeployConfigCache();
  unregisterDeployAdapter("fake-ci");
  rmSync(dir, { recursive: true, force: true });
});

describe("loadDeployConfig（v2）", () => {
  test("文件不存在 → null（= 未启用发布编排，行为同现状）", () => {
    expect(loadDeployConfig(join(dir, "nope.json"))).toBeNull();
  });
  test("坏 JSON → null 且不抛错（发布是增强项，不能因配置笔误卡死 deployed 闸门）", () => {
    expect(loadDeployConfig(writeCfg("{ 这不是 JSON"))).toBeNull();
  });
  test("v2 配置原样读回（connections/environments/poll）", () => {
    const cfg = loadDeployConfig(writeCfg({
      connections: { dev: { adapter: "fake-ci", options: { url: "https://ci.test", credFile: "~/.config/x.conf" } } },
      environments: [{ id: "test", label: "测试环境" }],
      poll: { intervalMs: 3000 },
    }));
    expect(cfg?.connections?.dev?.adapter).toBe("fake-ci");
    expect(cfg?.environments?.[0]?.id).toBe("test");
    expect(cfg?.poll?.intervalMs).toBe(3000);
  });
  test("v1 遗留（targets 键）加载不炸：告警一次并忽略（剥离子容，迁移交给 owner）", () => {
    const file = writeCfg({
      adapter: "jenkins", // v1 顶层三键一起给：全部忽略
      targets: { "*": { target: "old-job" } },
      options: { url: "https://old.example.com" },
      environments: [{ id: "test", label: "测试环境" }],
    });
    const warns: unknown[][] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => warns.push(a);
    let cfg: DeployConfig | null = null;
    try {
      cfg = loadDeployConfig(file);
      clearDeployConfigCache(); // 绕过 mtime 缓存再读一次：告警仍只一次（legacyWarned 按路径记忆）
      loadDeployConfig(file);
      clearDeployConfigCache();
      loadDeployConfig(file);
    } finally { console.warn = orig; }
    expect(warns.length).toBe(1); // 告警一次（不刷屏）
    expect(String(warns[0]?.[0])).toContain("targets");
    // 不含配置内容进日志（url/目标名不进 console）
    expect(String(warns[0]?.[0]) + String(warns[0]?.[1] ?? "")).not.toContain("old-job");
    expect(String(warns[0]?.[0]) + String(warns[0]?.[1] ?? "")).not.toContain("old.example.com");
    // 遗留键被剥离：下游永远看不到旧键；environments 保留
    expect((cfg as any)?.adapter).toBeUndefined();
    expect((cfg as any)?.targets).toBeUndefined();
    expect((cfg as any)?.options).toBeUndefined();
    expect(cfg?.environments?.[0]?.id).toBe("test");
  });
  test("saveDeployConfig 原子落盘且读回一致；缓存显式失效", () => {
    const file = join(dir, "saved.json");
    saveDeployConfig(file, { connections: { dev: { adapter: "fake-ci", options: { url: "https://s.test" } } } });
    const cfg = loadDeployConfig(file);
    expect(cfg?.connections?.dev?.options?.url).toBe("https://s.test");
    expect(readFileSync(file, "utf8")).toContain('"connections"');
  });
});

describe("validateDeployConfigInput（PUT 校验矩阵）", () => {
  const conn = { dev: { adapter: "fake-ci", options: { url: "https://ci.test", credFile: "~/.config/c.conf" } } };

  test("合法输入 → 规范化 cfg（去空白键名；空 environments 可省略）", () => {
    const v = validateDeployConfigInput({ connections: { " dev ": { adapter: "fake-ci", options: { url: " https://ci.test " } } }, environments: [{ id: " test ", label: " 测试 " }] });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.cfg.connections?.["dev"]?.options?.url).toBe("https://ci.test"); // options.url trim
      expect(v.cfg.environments?.[0]).toEqual({ id: "test", label: "测试" });
    }
    const v2 = validateDeployConfigInput({ connections: conn });
    expect(v2.ok && v2.cfg.environments).toBeUndefined();
  });
  test("adapter 未注册 → 拒绝并列出已注册适配器", () => {
    const v = validateDeployConfigInput({ connections: { dev: { adapter: "ghost-ci", options: { url: "https://x" } } } });
    expect(v.ok).toBe(false);
    expect(v.ok === false && v.error).toMatch(/ghost-ci 未注册/);
    expect(v.ok === false && v.error).toContain("fake-ci");
  });
  test("options.url 为空 → 拒绝（发布后端地址必填）", () => {
    for (const url of ["", "   ", undefined]) {
      const v = validateDeployConfigInput({ connections: { dev: { adapter: "fake-ci", options: { url } as any } } });
      expect(v.ok).toBe(false);
      expect(v.ok === false && v.error).toMatch(/options\.url/);
    }
  });
  test("environments id 空 / 重复 → 拒绝", () => {
    const empty = validateDeployConfigInput({ connections: conn, environments: [{ id: "  " }] });
    expect(empty.ok === false && empty.error).toMatch(/id 不能为空/);
    const dup = validateDeployConfigInput({ connections: conn, environments: [{ id: "test" }, { id: "test" }] });
    expect(dup.ok === false && dup.error).toMatch(/环境 id 重复/);
  });
  test("形状错误（connections 非对象 / environments 非数组 / 整体非对象）→ 人话拒绝", () => {
    expect(validateDeployConfigInput({ connections: [] }).ok).toBe(false);
    expect(validateDeployConfigInput({ environments: "x" }).ok).toBe(false);
    expect(validateDeployConfigInput("hello").ok).toBe(false);
  });
});

describe("validatePublishShape / validatePublishBlock（publish 块校验在 kernel）", () => {
  const cfg: DeployConfig = { connections: { dev: { adapter: "fake-ci" }, dev2: { adapter: "fake-ci" } } };

  test("形状合法：connection/target 非空即过（不查连接存在性——读盘时全局配置可能未加载）", () => {
    expect(validatePublishShape({ connection: "dev", target: "job-a" }).ok).toBe(true);
    expect(validatePublishShape({ connection: "dev", target: "job-a", envParams: { test: "prestg-hlk" }, params: { branch: "origin/main" } }).ok).toBe(true);
  });
  test("形状非法：缺 connection / 缺 target / envParams 非对象 / 空参数值 → 人话拒绝", () => {
    expect(validatePublishShape({ target: "j" }).ok === false && true).toBe(true);
    expect(validatePublishShape({ connection: "dev" }).ok).toBe(false);
    expect(validatePublishShape({ connection: "dev", target: "  " }).ok).toBe(false);
    expect(validatePublishShape({ connection: "dev", target: "j", envParams: "x" }).ok).toBe(false);
    expect(validatePublishShape({ connection: "dev", target: "j", envParams: { test: "" } }).ok).toBe(false);
    expect(validatePublishShape({ connection: "dev", target: "j", params: [] }).ok).toBe(false);
  });
  test("kernel 全量校验：connection 必须存在于 connections（列出现有连接），target 非空", () => {
    const bad = validatePublishBlock(cfg, { connection: "ghost", target: "j" });
    expect(bad.ok).toBe(false);
    expect(bad.ok === false && bad.error).toMatch(/ghost 未在部署配置里定义/);
    expect(bad.ok === false && bad.error).toContain("dev2");
    expect(validatePublishBlock(cfg, { connection: "dev", target: "job-a" }).ok).toBe(true);
    expect(validatePublishBlock(null, { connection: "dev", target: "job-a" }).ok).toBe(false); // 无连接配置 = 必拒
  });
  test("envParams 键不在 environments 不报错（适配器参数值任意）", () => {
    const v = validatePublishBlock(cfg, { connection: "dev", target: "j", envParams: { "随意键": "任意值", test: "prestg-hlk" } });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.block.envParams).toEqual({ "随意键": "任意值", test: "prestg-hlk" });
  });
});

describe("resolvePublishTarget / translateEnvForAdapter（业务环境→适配器参数值）", () => {
  const pub = { connection: "dev", target: " job-a ", params: { branch: "origin/main" }, envParams: { test: "prestg-hlk" } };

  test("target 直传 + params 带出；无 target → null（该票不触发发布）", () => {
    expect(resolvePublishTarget({ ...pub, target: "job-a" })).toEqual({ id: "job-a", params: { branch: "origin/main" } });
    expect(resolvePublishTarget(null)).toBeNull();
    expect(resolvePublishTarget({ connection: "dev", target: "" })).toBeNull();
  });
  test("翻译：envParams 有映射用映射值；无映射回传原值（v1 退化路径）；未选环境 → undefined", () => {
    expect(translateEnvForAdapter(pub, "test")).toBe("prestg-hlk");
    expect(translateEnvForAdapter(pub, "prod")).toBe("prod"); // 无映射：不劣化，回传原值
    expect(translateEnvForAdapter(pub, undefined)).toBeUndefined();
    expect(translateEnvForAdapter(null, "test")).toBe("test");
  });
});

describe("环境校验与清单（v2 语义不变：environments 是全项目共享的业务环境）", () => {
  const cfg: DeployConfig = { connections: { dev: { adapter: "fake-ci" } }, environments: [{ id: "test", label: "测试" }, { id: "test2" }] };

  test("deployEnvironments 过滤空 id 项并保留 label", () => {
    expect(deployEnvironments({ environments: [{ id: "a" }, { id: "" } as any, { id: "b", label: "B" }] }))
      .toEqual([{ id: "a" }, { id: "b", label: "B" }]);
    expect(deployEnvironments(null)).toEqual([]);
  });
  test("配置了清单：未知环境 → 拒绝（挡在状态变更之前）", () => {
    expect(validateDeployEnvironment(cfg, "test").ok).toBe(true);
    const bad = validateDeployEnvironment(cfg, "prod-x");
    expect(bad.ok).toBe(false);
    expect(bad.ok === false && bad.error).toMatch(/未知部署环境/);
  });
  test("未配置环境清单 / 未选环境 → 一律放行（配置方自由扩展）", () => {
    expect(validateDeployEnvironment({ connections: {} }, "whatever").ok).toBe(true);
    expect(validateDeployEnvironment(cfg, undefined).ok).toBe(true);
  });
});

describe("pollCfgOf", () => {
  test("缺省值：10s 间隔 / 30min 超时", () => {
    expect(pollCfgOf(null)).toEqual({ intervalMs: DEFAULT_POLL_INTERVAL_MS, timeoutMs: DEFAULT_POLL_TIMEOUT_MS });
  });
  test("配置值生效；非法值（0/负/非数）回落缺省——不许把轮询变成死循环", () => {
    expect(pollCfgOf({ poll: { intervalMs: 3_000, timeoutMs: 60_000 } })).toEqual({ intervalMs: 3_000, timeoutMs: 60_000 });
    expect(pollCfgOf({ poll: { intervalMs: 0, timeoutMs: -1 } })).toEqual({ intervalMs: DEFAULT_POLL_INTERVAL_MS, timeoutMs: DEFAULT_POLL_TIMEOUT_MS });
    expect(pollCfgOf({ poll: { intervalMs: "abc" as any } })).toEqual({ intervalMs: DEFAULT_POLL_INTERVAL_MS, timeoutMs: DEFAULT_POLL_TIMEOUT_MS });
  });
});

describe("deploy 域内置脱敏（不 import wecom-secret）", () => {
  test("maskUserTail：尾 4 位回显，空值归空串", () => {
    expect(maskUserTail("someone")).toBe("***eone");
    expect(maskUserTail("ab")).toBe("***ab"); // 不足 4 位原样长度
    expect(maskUserTail("")).toBe("");
    expect(maskUserTail(undefined)).toBe("");
    expect(maskUserTail(42)).toBe("");
  });
  test("sanitizeOptionsForClient：token/secret/password 键打码、user 键尾4位、其余透传", () => {
    const out = sanitizeOptionsForClient({ url: "https://ci.test", credFile: "~/.config/c.conf", envParam: "env", token: "leak-me", apiSecret: "s3cret", user: "someone", password: "pw" });
    expect(out.url).toBe("https://ci.test");
    expect(out.envParam).toBe("env");
    expect(out.token).toBe("***");
    expect(out.apiSecret).toBe("***");
    expect(out.password).toBe("***");
    expect(out.user).toBe("***eone");
    expect(JSON.stringify(out)).not.toContain("leak-me");
    expect(JSON.stringify(out)).not.toContain("s3cret");
  });
});
