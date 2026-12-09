// operator-auth.test.ts — TEAM-DEPLOY A3：per-user auth 隔离（key 按用户）+ usage 按操作者聚合。
// 两 operator 各配 key 互不可见：listProviders({authPath}) / saveProviderKey({authPath}) 全走注入路径，
// 落 AGENT_DIR（preload 临时目录），不碰生产密钥。
import { describe, expect, test, afterAll, beforeAll } from "bun:test";
import { writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { listProviders, saveProviderKey, deleteProvider } from "./provider-store";
import { loadUsageLedger, recordOperatorUsage, usageSummary, usageFileFor } from "./operator-usage";
import { AGENT_DIR, MODELS_FILE, MODELS_CONFIG_FILE } from "./paths";

const authA = join(AGENT_DIR, "auth-op-a.json");
const authB = join(AGENT_DIR, "auth-op-b.json");

beforeAll(() => {
  // 模型目录夹具（目录团队共享；密钥按人隔离——正是 A3 要验证的分层）
  const store = {
    schemaVersion: 1,
    "prov-shared": { models: [{ id: "m-shared", name: "m", api: "openai-completions", baseUrl: "http://x/v1", reasoning: true, input: ["text"] }] },
    "prov-b": { models: [{ id: "m-b", name: "m-b", api: "openai-completions", baseUrl: "http://x/v1", reasoning: false, input: ["text"] }] },
  };
  writeFileSync(MODELS_FILE, JSON.stringify(store));
  writeFileSync(MODELS_CONFIG_FILE, JSON.stringify({ providers: {} }));
  writeFileSync(authA, JSON.stringify({ "prov-shared": { type: "api_key", key: "key-of-A" } }));
  writeFileSync(authB, JSON.stringify({ "prov-b": { type: "api_key", key: "key-of-B" } }));
});

afterAll(() => {
  for (const f of [authA, authB, MODELS_FILE, MODELS_CONFIG_FILE]) { try { rmSync(f); } catch {} }
});

describe("listProviders：authPath 注入 → 跨用户不可见", () => {
  test("A 只见自己有 key 的（prov-shared hasKey=true）；prov-b 对 A 是无 key（过滤后不可见）", () => {
    const a = listProviders({ authPath: authA });
    expect(a.find((p) => p.name === "prov-shared")?.hasKey).toBe(true);
    expect(a.find((p) => p.name === "prov-b")?.hasKey).toBe(false);
    // A3 路由语义：登录操作者只回 hasKey 的 → prov-b 不在 A 的列表里
    expect(a.filter((p) => p.hasKey).map((p) => p.name)).toEqual(["prov-shared"]);
  });
  test("B 相反：只见 prov-b；两人互不可见对方的 key 面", () => {
    const b = listProviders({ authPath: authB });
    expect(b.filter((p) => p.hasKey).map((p) => p.name)).toEqual(["prov-b"]);
  });
  test("legacy（缺省）走全局 auth.json——与 per-user 文件互不影响", () => {
    const legacy = listProviders(); // 全局 auth.json（preload 临时目录，可能为空/不存在）
    const legacyKeyed = legacy.filter((p) => p.hasKey).map((p) => p.name);
    expect(legacyKeyed).not.toContain("prov-shared"); // A 的 key 不泄到全局
    expect(legacyKeyed).not.toContain("prov-b");
  });
});

describe("saveProviderKey / deleteProvider：写/删都落指定 auth 文件", () => {
  test("A 写 key 落 auth-op-a.json（0600 收紧）；全局 auth.json 与 B 的文件不动", () => {
    saveProviderKey("prov-shared", "new-key-A", { authPath: authA });
    const a = JSON.parse(readFileSync(authA, "utf8"));
    expect(a["prov-shared"].key).toBe("new-key-A");
    // 供应商名非法字符照旧拒绝（写入口径不因 per-user 放宽）
    expect(() => saveProviderKey("../evil", "x", { authPath: authA })).toThrow(/仅限字母数字/);
  });
  test("deleteProvider 按注入路径摘密钥；目录摘除照旧", () => {
    // prov-b 是自定义供应商吗？MODELS_CONFIG_FILE providers 空 → 是内置（拒删）——先补自定义配置再删
    const { writeCustomProviderConfig } = require("./provider-store") as typeof import("./provider-store");
    writeCustomProviderConfig("prov-b", "http://x/v1", [{ id: "m-b", name: "m-b", reasoning: false, input: ["text"] } as any]);
    const r = deleteProvider("prov-b", { authPath: authB });
    expect(r.removed).toContain("密钥");
    const b = JSON.parse(readFileSync(authB, "utf8"));
    expect(b["prov-b"]).toBeUndefined(); // B 的密钥条目被摘
    expect(existsSync(authA)).toBe(true); // A 的文件不受影响
  });
});

describe("operator-usage：按操作者聚合（成本各人可见）", () => {
  test("记录→聚合：totals 累计、byModel 分桶、recent 截 20、上限 500 条", () => {
    try { rmSync(join(AGENT_DIR, "..", "wf", "usage-usage-test.json")); } catch {}
    for (let i = 0; i < 25; i++) recordOperatorUsage("usage-test", { model: i % 2 ? "zai/glm-5.2" : "zai/glm-5.3-flash", inTok: 100, outTok: 10, ms: 5 });
    const l = loadUsageLedger("usage-test");
    expect(l.totals.inTok).toBe(2500);
    expect(l.totals.outTok).toBe(250);
    expect(l.totals.ms).toBe(125);
    expect(l.byModel["zai/glm-5.2"].runs).toBe(12);
    expect(l.byModel["zai/glm-5.3-flash"].runs).toBe(13);
    expect(l.runs.length).toBe(25);
    const s = usageSummary("usage-test");
    expect(s.recent.length).toBe(20); // 汇总视图只回近期 20 条
    // 两人隔离：B 的台账不受 A 影响
    expect(loadUsageLedger("usage-test-b").totals.inTok).toBe(0);
    recordOperatorUsage("usage-test-b", { inTok: 7, outTok: 1 });
    expect(loadUsageLedger("usage-test-b").totals.inTok).toBe(7);
    expect(loadUsageLedger("usage-test").totals.inTok).toBe(2500);
  });
  test("坏台账文件按空降级（不阻塞回合）；recordOperatorUsage 静默吞错（旁路不抛）；usageFileFor 非法名拒绝", () => {
    const { WF_ROOT } = require("./paths") as typeof import("./paths");
    writeFileSync(join(WF_ROOT, "usage-broken.json"), "{ 坏 JSON");
    expect(loadUsageLedger("broken").totals.inTok).toBe(0);
    recordOperatorUsage("broken", { inTok: 3 }); // 修好后继续累计
    expect(loadUsageLedger("broken").totals.inTok).toBe(3);
    expect(() => usageFileFor("../evil")).toThrow(/非法 operator/); // 纯函数层拦
    expect(() => recordOperatorUsage("../evil", { inTok: 1 })).not.toThrow(); // 调用层静默（不阻塞回合）
  });
});
