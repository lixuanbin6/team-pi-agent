// memory-gc.test.ts — PLAN-MEMORY-LIFECYCLE 一期：去重指纹纯函数 / 三分类生命周期矩阵 / GC 干跑与真删编排
// 纯函数直接喂夹具；IO 用 Bun.serve 假 mem0（随机端口），WF_ROOT 经 bun test preload 指向临时目录——
// 报告/备份落临时区 artifacts/memory-cleanup/，不碰生产 mem0（9800 kernel 正在跑，也绝不连它）。
import { describe, expect, test, afterAll } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MEMORY_CLEANUP_DIR, ageDays, backupMemoriesJsonl, bigramDice, classifyMemoryGc, completedAtOf,
  gcFetchScopeMemories, itemAtOf, knownMemoryScopes, metaOf, normalizeFingerprint, normalizeText, pickKeeper,
  planMemoryGc, planMerge, pruneGcReports, runMemoryGcOnce, stampNow,
  EPISODIC_TTL_DAYS, CORRECTION_IDLE_DAYS, CONVENTION_IDLE_DAYS,
} from "./memory-gc";
import { WF_ROOT } from "./paths";

const DAY = 86_400_000;
const NOW = Date.parse("2026-06-15T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const daysAgo = (n: number) => iso(NOW - n * DAY);

afterAll(() => rmSync(MEMORY_CLEANUP_DIR, { recursive: true, force: true })); // 报告/备份都在 preload 临时区

// ---------- 指纹归一与相似度（计划 §3 merge：指纹分组纯函数） ----------
describe("normalizeFingerprint / bigramDice：归一化指纹与组内相似度确认", () => {
  test("归一化：去空白/【】|，。：后取前 30 字符；中文按字符计", () => {
    expect(normalizeFingerprint("【约定】提交前，先跑 verify。")).toBe(normalizeFingerprint("约定 提交前先跑 verify")); // 标点/空白不敏感
    expect(normalizeFingerprint("一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一")).toHaveLength(30); // 40 字截到 30
    expect(normalizeFingerprint("。。。||：")).toBe(""); // 全标点 → 空指纹（planMerge 跳过）
  });

  test("Dice：完全相同=1；同前缀不同语义 < 阈值方向；无内容=0", () => {
    expect(bigramDice("云效 create 创建任务", "云效create创建任务。")).toBe(1); // 归一后相同
    expect(bigramDice("", "任意")).toBe(0);
    const same = bigramDice("发布 service-customer 至集群 A 并验证发布结果", "发布 service-customer 至集群 A 并验证发布结果是否成功");
    const diff = bigramDice("发布 service-customer 至集群 A 并验证发布结果", "命名规范统一使用 camelCase 变量命名规则说明");
    expect(same).toBeGreaterThan(0.75);
    expect(diff).toBeLessThan(0.75);
  });
});

// ---------- 最优保留规则 + metadata None 容错（计划 §3 merge：最优保留/metadata None） ----------
describe("pickKeeper / planMerge：保守两层合并", () => {
  const m = (id: string, memory: string, meta?: any, created_at?: string) => ({ id, memory, metadata: meta, created_at });

  test("最优保留：有 metadata.at 且最新优先；无时间戳时更长内容优先；同长 id 字典序稳定", () => {
    expect(pickKeeper([
      m("old", "重复内容更短", { at: daysAgo(30) }),
      m("new", "重复内容更短但不是最新措辞", { at: daysAgo(1) }),
    ]).id).toBe("new");
    expect(pickKeeper([
      m("a", "短", undefined),
      m("b", "更长更完整的内容没有时间戳", undefined),
    ]).id).toBe("b");
    expect(pickKeeper([m("z2", "一样长"), m("a1", "一样长")]).id).toBe("a1");
  });

  test("metadata None/字符串/缺失容错：不炸、按无时间戳处理、时间锚回退 created_at", () => {
    expect(metaOf(m("x", "内容", null))).toEqual({ ticket: "", at: "", kind: "" });
    expect(metaOf(m("x", "内容", '{"at":"2026-01-01T00:00:00.000Z","kind":"convention"}'))).toEqual({ at: "2026-01-01T00:00:00.000Z", kind: "convention", ticket: "" }); // 脏形态：metadata 被序列化
    expect(metaOf(m("x", "内容", ["数组形态"]))).toEqual({ ticket: "", at: "", kind: "" });
    expect(itemAtOf(m("x", "内容", undefined, daysAgo(10)))).toBe(daysAgo(10)); // at 缺失 → created_at 兜底
    expect(itemAtOf(m("x", "内容", { at: daysAgo(5) }))).toBe(daysAgo(5));      // at 优先于 created_at
  });

  test("planMerge：真重复（同指纹+高相似）成组删；同 30 字前缀但语义漂移 → 相似度确认拦下，保留不删", () => {
    const head = "云效创建任务时必须填写统一的模板字段并且带上验收标准说明格式"; // 归一后 30 字（同前缀指纹）
    const tailA = "版本甲的场景补充说明内容各不相同差异部分较长足以拉开相似度";
    const tailB = "另一套完全不同的叙述与前面描述无关信息更多补充部分也不重叠";
    const groups = planMerge([
      m("k1", "云效 create 创建任务要用统一的模板字段", { at: daysAgo(1) }),
      m("d1", "云效 create 创建任务要用统一的模板字段（旧）", { at: daysAgo(30) }),
      m("va", `${head}【甲】${tailA}`, { at: daysAgo(1) }),   // 同 30 字前缀成组
      m("vb", `${head}【乙】${tailB}`, { at: daysAgo(30) }),  // 同 30 字前缀成组，但后缀语义已漂移
    ]);
    expect(bigramDice(normalizeText(`${head}【甲】${tailA}`), normalizeText(`${head}【乙】${tailB}`))).toBeLessThan(0.75); // 前置：全文相似度确实不达标
    expect(groups).toHaveLength(1); // va/vb 组 deletes 为空 → 不出组；只有 k1/d1 真重复组
    expect(groups[0].keep.id).toBe("k1");
    expect(groups[0].deletes.map((d) => d.id)).toEqual(["d1"]);
  });

  test("planMerge：空文本/空指纹不进删除计划；单条不成组", () => {
    expect(planMerge([m("e", ""), m("e2", "   "), m("e3", "。。。"), m("solo", "独立一条不重复")])).toEqual([]);
  });
});

// ---------- 三分类生命周期矩阵（计划 §3 GC：三分类条件矩阵/工单状态判定） ----------
describe("completedAtOf：工单完结判定（deployed/archived）", () => {
  const ev = (at: string, detail: string) => ({ type: "stage", at, detail });

  test("完结票取最近一次「→ deployed」事件；无事件回退 updatedAt；未完结 → null", () => {
    const t = { stage: "deployed", updatedAt: daysAgo(2), events: [ev(daysAgo(40), "developing → deployed"), ev(daysAgo(10), "deployed → testing"), ev(daysAgo(5), "testing → deployed")] };
    expect(completedAtOf(t)).toBe(daysAgo(5)); // 最近一次 deployed（回退重走）
    expect(completedAtOf({ stage: "deployed", updatedAt: daysAgo(3) })).toBe(daysAgo(3)); // 老数据无 events
    expect(completedAtOf({ stage: "developing", updatedAt: daysAgo(1), archived: true })).toBe(daysAgo(1)); // archived 标记也算完结
    expect(completedAtOf({ stage: "testing", updatedAt: daysAgo(1) })).toBeNull();
    expect(completedAtOf(undefined)).toBeNull();
  });

  test("ageDays：向下取整天龄；不可解析时间 → null", () => {
    expect(ageDays(daysAgo(30), NOW)).toBe(30);
    expect(ageDays(iso(NOW - DAY / 2), NOW)).toBe(0);
    expect(ageDays("", NOW)).toBeNull();
  });
});

describe("classifyMemoryGc：episodic / correction / convention / legacy 判定矩阵", () => {
  const T_DONE = { stage: "deployed", updatedAt: daysAgo(40), events: [{ type: "stage", at: daysAgo(40), detail: "developing → deployed" }] };
  const T_DONE_FRESH = { stage: "deployed", updatedAt: daysAgo(10) };
  const T_WIP = { stage: "developing", updatedAt: daysAgo(1) };
  const T_ARCHIVED = { stage: "picked", archived: true, updatedAt: daysAgo(60) };
  const ctx = (sidecar: Record<string, { hits: number; firstSeen: number }> = {}): any => ({ sidecar, ticketsById: { T_DONE, T_DONE_FRESH, T_WIP, T_ARCHIVED }, now: NOW });

  test("episodic：工单完结满 30 天 → 清；未满/未完结/工单解析不到/无工单号/时间不可判 → 全保守保留", () => {
    expect(classifyMemoryGc({ id: "e1", kind: "episodic", ticket: "T_DONE", at: daysAgo(1) }, ctx()).action).toBe("delete"); // 完结 40 天 ≥ 30
    expect(classifyMemoryGc({ id: "e2", kind: "episodic", ticket: "T_DONE_FRESH", at: daysAgo(1) }, ctx()).reason).toContain("仅 10 天");
    expect(classifyMemoryGc({ id: "e3", kind: "episodic", ticket: "T_WIP", at: daysAgo(400) }, ctx()).reason).toContain("未完结");
    expect(classifyMemoryGc({ id: "e4", kind: "episodic", ticket: "NOPE", at: daysAgo(400) }, ctx()).reason).toContain("解析不到");
    expect(classifyMemoryGc({ id: "e5", kind: "episodic", ticket: "", at: daysAgo(400) }, ctx()).reason).toContain("无工单号");
    expect(classifyMemoryGc({ id: "e6", kind: "episodic", ticket: "T_ARCHIVED", at: daysAgo(1) }, ctx()).action).toBe("delete"); // archived 完结 60 天
  });

  test("correction：180 天零召回 → 清；有召回/账龄不足/无时间 → 保留", () => {
    expect(classifyMemoryGc({ id: "c1", kind: "correction", at: daysAgo(CORRECTION_IDLE_DAYS + 1) }, ctx()).action).toBe("delete");
    expect(classifyMemoryGc({ id: "c2", kind: "correction", at: daysAgo(200) }, ctx({ c2: { hits: 3, firstSeen: NOW } })).reason).toContain("有召回 3 次");
    expect(classifyMemoryGc({ id: "c3", kind: "correction", at: daysAgo(100) }, ctx()).reason).toContain("账龄仅 100 天");
    expect(classifyMemoryGc({ id: "c4", kind: "correction", at: "" }, ctx()).reason).toContain("账龄不可判");
    expect(classifyMemoryGc({ id: "c5", kind: "correction", at: daysAgo(CORRECTION_IDLE_DAYS) }, ctx()).action).toBe("delete"); // 恰好 180 天
  });

  test("convention：365 天零召回 → 清；有召回或不满年 → 保留", () => {
    expect(classifyMemoryGc({ id: "v1", kind: "convention", at: daysAgo(CONVENTION_IDLE_DAYS + 10) }, ctx()).action).toBe("delete");
    expect(classifyMemoryGc({ id: "v2", kind: "convention", at: daysAgo(400) }, ctx({ v2: { hits: 1, firstSeen: NOW } })).action).toBe("keep");
    expect(classifyMemoryGc({ id: "v3", kind: "convention", at: daysAgo(364) }, ctx()).action).toBe("keep");
  });

  test("legacy 旧数据无 kind：按 convention 保守口径判定，reason 注明口径来源", () => {
    expect(classifyMemoryGc({ id: "l1", at: daysAgo(400) }, ctx()).action).toBe("delete");
    expect(classifyMemoryGc({ id: "l1", at: daysAgo(400) }, ctx()).reason).toContain("未分类");
    expect(classifyMemoryGc({ id: "l2", at: daysAgo(100) }, ctx()).action).toBe("keep"); // 旧数据不套用 180 天 correction 档
  });

  test("planMemoryGc：逐条带 scope/memory 全量计划（dry-run 报告要能看每条理由）", () => {
    const items = [
      { scope: "s", id: "p1", memory: "工单过程事实", metadata: { kind: "episodic", ticket: "T_DONE", at: daysAgo(1) } },
      { scope: "s", id: "p2", memory: "长期约定", metadata: { kind: "convention", at: daysAgo(1) } },
    ];
    const plan = planMemoryGc(items as any, ctx());
    expect(plan.map((p) => p.action)).toEqual(["delete", "keep"]);
    expect(plan[0].scope).toBe("s");
  });
});

// ---------- IO 与编排：假 mem0（Bun.serve 随机端口）----------
function fakeMem0(scopes: Record<string, any[]>) {
  const deleted: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const u = new URL(req.url);
      if (req.method === "GET" && u.pathname === "/memories") {
        const scope = u.searchParams.get("user_id") ?? "";
        if (scope === "s-broken") return new Response("boom", { status: 500 });
        return Response.json({ results: scopes[scope] ?? [] });
      }
      if (req.method === "DELETE" && u.pathname.startsWith("/memories/")) {
        deleted.push(decodeURIComponent(u.pathname.slice("/memories/".length)));
        return Response.json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { server, deleted, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

const T_DONE = { stage: "deployed", updatedAt: daysAgo(40), events: [{ type: "stage", at: daysAgo(40), detail: "developing → deployed" }] };

describe("runMemoryGcOnce：干跑默认 / 真删备份先行 / 单 scope 失败不拖垮整轮", () => {
  const items = [
    { id: "mg-e1", memory: "发布 service-x 至集群（工单过程）", metadata: { kind: "episodic", ticket: "T1", at: daysAgo(1) } },
    { id: "mg-c1", memory: "纠偏：接口返回 VO 不是 DTO", metadata: { kind: "correction", at: daysAgo(200) } },
    { id: "mg-v1", memory: "约定：提交前先跑 verify", metadata: { kind: "convention", at: daysAgo(400) } },
    { id: "mg-keep", memory: "高频约定：用 bun 不用 npm", metadata: { kind: "convention", at: daysAgo(400) } },
    { id: "mg-unknown", memory: "没有时间戳的老条目", metadata: null },
  ];
  const sidecar = { "mg-keep": { hits: 9, firstSeen: NOW - DAY } };

  test("dry-run 默认：只写报告不删 mem0、不产备份；报告含逐条 action/reason", async () => {
    const m = fakeMem0({ "s-demo": structuredClone(items) });
    try {
      const before = existsSync(MEMORY_CLEANUP_DIR) ? readdirNames() : [];
      const rep = await runMemoryGcOnce({ url: m.url, scopes: ["s-demo"], now: NOW, sidecar, ticketsById: { T1: T_DONE } as any, quiet: true });
      expect(rep.apply).toBe(false);
      expect(rep.deleteTotal).toBe(3); // episodic 完结 + correction 200 天零召回 + convention 400 天零召回
      expect(m.deleted).toEqual([]);   // 干跑不删
      expect(rep.scopes[0].backupFile).toBeUndefined(); // 干跑不产备份
      expect(rep.scopes[0].entries.filter((e) => e.action === "keep")).toHaveLength(2); // keep 计划也在报告里
      expect(existsSync(rep.reportFile!)).toBe(true);
      const onDisk = JSON.parse(readFileSync(rep.reportFile!, "utf8"));
      expect(onDisk.deleteTotal).toBe(3);
      expect(readdirNames().length).toBe(before.length + 1); // 只新增报告文件，无备份 jsonl
    } finally { m.stop(); }
  });

  test("apply（真删）：备份 jsonl 先行且含全量字段；DELETE 逐条发生；dry-run 阶段产出的报告不重放", async () => {
    const m = fakeMem0({ "s-demo": structuredClone(items) });
    try {
      const rep = await runMemoryGcOnce({ url: m.url, scopes: ["s-demo"], now: NOW, sidecar, ticketsById: { T1: T_DONE } as any, apply: true, quiet: true });
      expect(rep.apply).toBe(true);
      expect(m.deleted.sort()).toEqual(["mg-c1", "mg-e1", "mg-v1"]); // mg-keep（有召回）/mg-unknown（无时间）保留
      expect(rep.scopes[0].deletedOk.sort()).toEqual(["mg-c1", "mg-e1", "mg-v1"]);
      // 备份先行：jsonl 与 DELETE 的先后由编排顺序保证（先写文件再发请求）；此处验证备份可重灌形态
      const backup = rep.scopes[0].backupFile!;
      expect(existsSync(backup)).toBe(true);
      const lines = readFileSync(backup, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines.map((l) => l.id).sort()).toEqual(["mg-c1", "mg-e1", "mg-v1"]);
      expect(lines[0]).toHaveProperty("memory");
      expect(lines[0]).toHaveProperty("metadata");
      expect(lines[0].user_id).toBe("s-demo");
    } finally { m.stop(); }
  });

  test("TEAM_PI_MEMORY_GC_APPLY=1 环境开关等价 apply；单 scope 拉取失败只记 error 不拖垮整轮", async () => {
    process.env.TEAM_PI_MEMORY_GC_APPLY = "1";
    const m = fakeMem0({ "s-demo": structuredClone(items), "s-broken": [] });
    try {
      const rep = await runMemoryGcOnce({ url: m.url, scopes: ["s-demo", "s-broken"], now: NOW, sidecar, ticketsById: { T1: T_DONE } as any, quiet: true });
      expect(rep.apply).toBe(true); // env 开关生效
      expect(m.deleted).toHaveLength(3);
      const broken = rep.scopes.find((s) => s.scope === "s-broken")!;
      expect(broken.error).toContain("500");
      expect(broken.total).toBe(0);
    } finally {
      delete process.env.TEAM_PI_MEMORY_GC_APPLY; // 绝不泄漏给同进程其他测试文件
      m.stop();
    }
  });
});

// ---------- 拉取 / scope 枚举 / 备份 / 报告裁剪 ----------
describe("gcFetchScopeMemories / knownMemoryScopes / backupMemoriesJsonl / pruneGcReports", () => {
  test("拉取容错：metadata=None、memory 用 data 字段、无 id 条目被过滤", async () => {
    const m = fakeMem0({ "s": [{ id: "a", memory: "正常", metadata: null }, { id: "b", data: "data 字段形态" }, { id: "", memory: "无 id 丢弃" }] });
    try {
      const got = await gcFetchScopeMemories(m.url, "s");
      expect(got.map((x) => x.id)).toEqual(["a", "b"]);
      expect(got[1].memory).toBe("data 字段形态");
      await expect(gcFetchScopeMemories(m.url, "s-broken")).rejects.toThrow(); // 非 200 上抛（调用方按 scope 级容错）
    } finally { m.stop(); }
  });

  test("knownMemoryScopes：projects/agents 全量 + memory.scope 覆盖 + 留空回退项目名 + 去重排序", () => {
    const proj = join(WF_ROOT, "projects");
    mkdirSync(join(proj, "mg-ws-a"), { recursive: true });
    writeFileSync(join(proj, "mg-ws-a", "workspace.json"), JSON.stringify({ name: "mg-ws-a", memory: { enabled: true, scope: "sc-custom" } }));
    mkdirSync(join(proj, "mg-ws-b"), { recursive: true });
    writeFileSync(join(proj, "mg-ws-b", "workspace.json"), JSON.stringify({ name: "mg-ws-b" })); // 留空 → 项目名
    mkdirSync(join(proj, "mg-ws-c"), { recursive: true }); // 无 workspace.json：listWorkspaces 不列出 projects 下的它
    mkdirSync(join(WF_ROOT, "agents", "mg-ws-d"), { recursive: true });
    try {
      const scopes = knownMemoryScopes();
      expect(scopes).toContain("sc-custom");
      expect(scopes).toContain("mg-ws-b");
      expect(scopes).toContain("mg-ws-d"); // agents 无 workspace.json 也是工作区（listWorkspaces 口径）
      expect(scopes).not.toContain("mg-ws-c");
      expect([...scopes].sort()).toEqual(scopes);
    } finally {
      rmSync(join(proj, "mg-ws-a"), { recursive: true, force: true });
      rmSync(join(proj, "mg-ws-b"), { recursive: true, force: true });
      rmSync(join(proj, "mg-ws-c"), { recursive: true, force: true });
      rmSync(join(WF_ROOT, "agents", "mg-ws-d"), { recursive: true, force: true });
    }
  });

  test("备份 jsonl：一行一条全量字段（id/memory/metadata/created_at/user_id），可逐行 JSON.parse", () => {
    const file = join(MEMORY_CLEANUP_DIR, "unit-backup.jsonl");
    backupMemoriesJsonl([{ id: "b1", memory: "文本", metadata: { kind: "convention", at: daysAgo(1) }, created_at: daysAgo(1), scope: "sc" }], file);
    const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({ id: "b1", memory: "文本", metadata: { kind: "convention", at: daysAgo(1) }, created_at: daysAgo(1), user_id: "sc" });
  });

  test("pruneGcReports：只裁 -gc-report.json 保留 30 份；*.jsonl 备份永不清（隔离目录，不碰集成测试报告）", () => {
    const dir = join(MEMORY_CLEANUP_DIR, "prune-fixture");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 32; i++) writeFileSync(join(dir, `2026010${Math.floor(i / 10)}-${String(i).padStart(2, "0")}0000-gc-report.json`), "{}");
    writeFileSync(join(dir, "x-merge-s.jsonl"), "{}\n");
    const removed = pruneGcReports(30, dir);
    expect(removed).toHaveLength(2); // 32-30
    const left = readdirSync(dir);
    expect(left.filter((f) => f.endsWith("-gc-report.json"))).toHaveLength(30);
    expect(left.filter((f) => f.endsWith(".jsonl"))).toHaveLength(1); // 备份不受裁剪影响
  });

  test("stampNow：yyyyMMdd-HHmmss 形态（文件名字典序=时间序）", () => {
    expect(stampNow(new Date("2026-12-16T09:08:07"))).toMatch(/^20261216-090807$/);
  });
});

const readdirNames = (): string[] => { try { return readdirSync(MEMORY_CLEANUP_DIR); } catch { return []; } };
