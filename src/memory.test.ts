import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  readMemoryGlobal, writeMemoryGlobal, readMemoryProject, writeMemoryProject,
  memScope, memCfgOf, shouldRemember, memoryKindOf, renderMemoryBlock, MEMORY_FRAMEWORK,
  memSearch, memAdd, memList, sanitizeMemError, type MemCfg, type MemKind,
} from "./memory";
import { MEMORY_HITS_FILE, memoryHitsOf } from "./core/memory-hits";

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "team-pi-mem-"));
  return {
    globalFile: join(dir, "memory.json"),
    wsFile: join(dir, "workspace.json"),
    dir,
  };
};

test("global memory config roundtrip; missing file = disabled", () => {
  const { globalFile } = tmp();
  expect(readMemoryGlobal(globalFile).url).toBe("");
  writeMemoryGlobal(globalFile, "http://127.0.0.1:8050/");
  expect(readMemoryGlobal(globalFile).url).toBe("http://127.0.0.1:8050/");
  expect(existsSync(globalFile)).toBe(true);
});

test("project memory config roundtrip preserves sibling keys", () => {
  const { wsFile } = tmp();
  writeFileSync(wsFile, JSON.stringify({ name: "demo", mcp: [{ name: "docs", enabled: true }] }));
  writeMemoryProject(wsFile, { enabled: true, scope: "" });
  const cfg = JSON.parse(readFileSync(wsFile, "utf8"));
  expect(cfg.name).toBe("demo");
  expect(cfg.mcp).toHaveLength(1);
  expect(cfg.memory.enabled).toBe(true);
  expect(readMemoryProject(wsFile)).toEqual({ enabled: true, scope: "" });
});

test("scope resolution: empty/missing scope falls back to project name", () => {
  expect(memScope({ name: "demo", memory: { scope: "  " } })).toBe("demo");
  expect(memScope({ name: "demo" })).toBe("demo");
  expect(memScope({ name: "demo", memory: { scope: "org:x/proj:demo" } })).toBe("org:x/proj:demo");
  expect(memScope({ memory: { scope: "solo" } })).toBe("solo");
});

test("memCfgOf: null when global url missing, project disabled, or scope empty", () => {
  const { globalFile, wsFile } = tmp();
  writeFileSync(wsFile, JSON.stringify({ name: "demo" }));
  expect(memCfgOf(globalFile, wsFile)).toBeNull(); // 全局未配

  writeMemoryGlobal(globalFile, "http://m0:8050");
  expect(memCfgOf(globalFile, wsFile)).toBeNull(); // 项目未开

  writeMemoryProject(wsFile, { enabled: true, scope: "" });
  const cfg = memCfgOf(globalFile, wsFile)!;
  expect(cfg.scope).toBe("demo"); // 留空 = 项目名
  expect(cfg.url).toBe("http://m0:8050");

  writeMemoryProject(wsFile, { enabled: true, scope: "org:x/proj:demo" });
  expect(memCfgOf(globalFile, wsFile)!.scope).toBe("org:x/proj:demo");
});

test("write signal gate: explicit intent hits, progress chatter does not", () => {
  expect(shouldRemember("记住：本项目 Oracle 分页必须用 FETCH NEXT")).toBe(true);
  expect(shouldRemember("以后都先跑 bun test 再提交")).toBe(true);
  expect(shouldRemember("别再把工作区配置放进仓库")).toBe(true);
  expect(shouldRemember("纠正一下，这个字段是租户 id")).toBe(true);
  expect(shouldRemember("已提交，等待验收")).toBe(false);
  expect(shouldRemember("两仓库已提交")).toBe(false);
  expect(shouldRemember("帮我看看这个报错")).toBe(false);
});

// ---------- G4：写入分级 / 注入框架与日期 / 检索链路 metadata.at 透传 ----------

test("memoryKindOf: 不再/别再/纠正类词 → correction，其余命中门禁 → convention", () => {
  expect(memoryKindOf("别再把 CONSOLE_LOG 打进生产")).toBe("correction");
  expect(memoryKindOf("不要再在 init 里做 IO")).toBe("correction");
  expect(memoryKindOf("纠正：这个接口返回的是 VO 不是 DTO")).toBe("correction");
  expect(memoryKindOf("下次别用 root 账号跑迁移")).toBe("correction");
  expect(memoryKindOf("记住：本项目 Oracle 分页必须用 FETCH NEXT")).toBe("convention");
  expect(memoryKindOf("约定：提交前先跑 verify.sh")).toBe("convention");
});

test("renderMemoryBlock: 框架行 + 每条日期；空命中返回空串", () => {
  expect(renderMemoryBlock([])).toBe("");
  const block = renderMemoryBlock([
    { id: "1", memory: "分页用 FETCH NEXT", at: "2026-12-09T10:00:00.000Z" },
    { id: "2", memory: "老规矩：先跑 verify" }, // 无 at（老条目）→ 不带日期但不报错
  ]);
  expect(block).toContain("<memory-context>");
  expect(block).toContain(MEMORY_FRAMEWORK);
  expect(block).toContain("- 分页用 FETCH NEXT（记忆于 2026-12-09）");
  expect(block).toContain("- 老规矩：先跑 verify\n");
  expect(block.endsWith("</memory-context>\n\n")).toBe(true);
});

// mock mem0 OSS REST server：验证检索链路不再丢 metadata.at、写入带 kind、列表分页切片
function mockMem0(opts: { searchResults?: any[]; allMemories?: any[] }) {
  const added: any[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const u = new URL(req.url);
      if (req.method === "POST" && u.pathname === "/search") {
        return Response.json({ results: opts.searchResults ?? [] });
      }
      if (req.method === "POST" && u.pathname === "/memories") {
        added.push(await req.json());
        return Response.json({ ok: true });
      }
      if (req.method === "GET" && u.pathname === "/memories") {
        const limit = Number(u.searchParams.get("limit") ?? 50);
        return Response.json({ results: (opts.allMemories ?? []).slice(0, limit) });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { server, added, stop: () => server.stop(true) };
}

const memCfgOfUrl = (url: string): MemCfg => ({ url, enabled: true, scope: "demo" });

test("memSearch: metadata.at 恢复透传（存了但检索链路丢弃——已修复）", async () => {
  const m = mockMem0({
    searchResults: [
      { id: "a1", memory: "带时间戳的记忆", metadata: { at: "2026-12-08T09:30:00.000Z", kind: "convention" } },
      { id: "a2", memory: "无 metadata 的老条目", created_at: "2026-12-01T00:00:00.000Z" },
      { id: "a3", memory: "什么时间都没有" },
    ],
  });
  try {
    const hits = await memSearch(memCfgOfUrl(`http://127.0.0.1:${m.server.port}`), "测试");
    expect(hits).toHaveLength(3);
    expect(hits[0].at).toBe("2026-12-08T09:30:00.000Z");
    expect(hits[1].at).toBe("2026-12-01T00:00:00.000Z"); // created_at 兼容回退
    expect(hits[2].at).toBeUndefined();
  } finally { m.stop(); }
});

test("memAdd: kind 写进 metadata（纠偏/约定分级）", async () => {
  const m = mockMem0({});
  try {
    const url = `http://127.0.0.1:${m.server.port}`;
    await memAdd(memCfgOfUrl(url), "别再直接改生产表", "", "HLKCRM-123", "correction");
    await memAdd(memCfgOfUrl(url), "记住：提交前跑 verify", ""); // 缺省 convention
    expect(m.added).toHaveLength(2);
    expect(m.added[0].metadata.kind).toBe("correction");
    expect(m.added[0].metadata.ticket).toBe("HLKCRM-123");
    expect(typeof m.added[0].metadata.at).toBe("string"); // 约定/纠偏 metadata 都带日期
    expect(m.added[1].metadata.kind).toBe("convention");
  } finally { m.stop(); }
});

// ---------- PLAN-MEMORY-LIFECYCLE C：episodic 三分类写入 ----------

test("memAdd episodic 默认分级：带 ticket 未显式 kind → episodic；无 ticket → convention（旧调用零感知）", async () => {
  const m = mockMem0({});
  try {
    const url = memCfgOfUrl(`http://127.0.0.1:${m.server.port}`);
    await memAdd(url, "完成工单 HLKCRM-9 的发布", "digest", "HLKCRM-9"); // ticket 非空 + 无 kind → episodic
    await memAdd(url, "记住：提交前跑 verify", "");                       // 无 ticket + 无 kind → convention
    await memAdd(url, "以后都跑 bun test", "", "");                        // 空串 ticket 视同无 ticket
    expect(m.added[0].metadata.kind).toBe("episodic");
    expect(m.added[0].metadata.ticket).toBe("HLKCRM-9");
    expect(m.added[1].metadata.kind).toBe("convention");
    expect(m.added[2].metadata.kind).toBe("convention"); // ticket="" 不触发 episodic（工单号判空）
  } finally { m.stop(); }
});

test("memAdd 显式 kind 不被 ticket 覆盖：工单会话里的纠偏词仍落 correction", async () => {
  const m = mockMem0({});
  try {
    const url = memCfgOfUrl(`http://127.0.0.1:${m.server.port}`);
    await memAdd(url, "别再用 npm 装依赖", "", "HLKCRM-9", "correction"); // 显式 correction 优先于 ticket 默认
    await memAdd(url, "本项目约定用 bun", "", "HLKCRM-9", "convention");   // 显式 convention 同样不覆盖
    expect(m.added[0].metadata.kind).toBe("correction");
    expect(m.added[1].metadata.kind).toBe("convention");
  } finally { m.stop(); }
});

test("MemKind 三分类：memoryKindOf 判定逻辑不变（G4 正则），episodic 只由 memAdd ticket 默认规则产生", () => {
  // G4 正则回归：纠偏词判定零改动——episodic 从不出自 memoryKindOf
  expect(memoryKindOf("别再这样")).toBe("correction");
  expect(memoryKindOf("记住约定")).toBe("convention");
  const kinds: MemKind[] = ["correction", "convention", "episodic"]; // 类型面：三枚举合法
  expect(kinds).toHaveLength(3);
});

test("memList: page/pageSize 分页切片，不再 500 静默截断", async () => {
  const all = Array.from({ length: 130 }, (_, i) => ({ id: String(i), memory: `记忆 ${i}`, metadata: { at: "2026-12-01T00:00:00.000Z", kind: i === 7 ? "correction" : "convention" } }));
  const m = mockMem0({ allMemories: all });
  try {
    const url = memCfgOfUrl(`http://127.0.0.1:${m.server.port}`);
    // mem0 OSS REST 无 offset：total=已取到的条数上限指示（服务端只会回 min(limit, 存量)），
    // hasMore=服务端回满本轮请求（可能还有）——翻到回不满即真实见底，不再 500 硬截断静默丢
    const p1 = await memList(url, { page: 1, pageSize: 50 });
    expect(p1.items).toHaveLength(50);
    expect(p1.items[0].id).toBe("0");
    expect(p1.hasMore).toBe(true);
    expect(p1.total).toBe(50);
    const p2 = await memList(url, { page: 2, pageSize: 50 });
    expect(p2.items.map((x) => x.id)).toEqual(Array.from({ length: 50 }, (_, i) => String(50 + i)));
    expect(p2.total).toBe(100);
    const p3 = await memList(url, { page: 3, pageSize: 50 });
    expect(p3.items).toHaveLength(30); // 130 = 50+50+30：第 3 页拿到尾部
    expect(p3.items[29].id).toBe("129");
    expect(p3.hasMore).toBe(false);
    expect(p3.total).toBe(130); // 回不满 → total 即真实总量
    const p99 = await memList(url, { page: 99, pageSize: 50 });
    expect(p99.items).toHaveLength(0); // 越界页安全
    const kind7 = p1.items.find((x) => x.id === "7");
    expect(kind7?.kind).toBe("correction"); // 分级标签在列表可见
  } finally { m.stop(); }
});

// F3 审查：memory-add SSE 帧对所有客户端可见——失败原因必须脱敏（不含内网地址/密钥），完整错误只进服务端日志
test("sanitizeMemError: 抹 URL/IP/密钥，留短分类原因", () => {
  expect(sanitizeMemError("fetch failed: http://10.2.3.4:8050/memories timeout")).not.toContain("10.2.3.4");
  expect(sanitizeMemError("fetch failed: http://10.2.3.4:8050/memories timeout")).toContain("<mem0>");
  expect(sanitizeMemError("connect ECONNREFUSED 192.168.1.7:8050")).toBe("connect ECONNREFUSED <mem0>");
  expect(sanitizeMemError("auth failed sk-live-abcdef1234567890")).not.toContain("abcdef1234567890");
  expect(sanitizeMemError("auth failed sk-live-abcdef1234567890")).toContain("<key>");
  expect(sanitizeMemError("  mem0   502  Bad Gateway  ")).toBe("mem0 502 Bad Gateway"); // 无敏感信息时保留原语义
  expect(sanitizeMemError("x".repeat(500)).length).toBeLessThanOrEqual(80); // 短原因
});

// ---------- §1 重要性评分（TODO-MEMORY-UPGRADE）：注入重排 / 退化兼容 / 列表透出 ----------
// sidecar 落 preload 的临时 WF_ROOT；用独立 id 前缀（wh-/wl-）+ 用例结束清文件，不污染同进程其他用例。

test("memSearch 重排：有召回的老条目赢过无召回的新条目；被选中条目记召回（fire-and-forget 落盘）", async () => {
  const now = Date.now();
  writeFileSync(MEMORY_HITS_FILE, JSON.stringify({ "wh-old": { hits: 15, firstSeen: now - 86_400_000 } }));
  const m = mockMem0({
    searchResults: [
      { id: "wh-new", memory: "新观察，零召回", score: 0.9 },
      { id: "wh-old", memory: "高频约定", score: 0.8, metadata: { at: new Date(now - 86_400_000).toISOString() } },
    ],
  });
  try {
    const hits = await memSearch(memCfgOfUrl(`http://127.0.0.1:${m.server.port}`), "约定");
    // 0.8×(1+15×0.1)×30/31≈1.16 > 0.9×0.4=0.36（新条目无时间戳 → 中性老龄 0.4，不再压老存量）→ 高频老条目反超到首位
    expect(hits.map((h) => h.id)).toEqual(["wh-old", "wh-new"]);
    expect(hits[0]).not.toHaveProperty("finalScore"); // 对外返回形状不变（MemHit，权重只进内部）
    expect(memoryHitsOf("wh-old")?.hits).toBe(16); // 15+1：被选中才计数（memSearch 同步落盘后再返回）
    expect(memoryHitsOf("wh-new")?.hits).toBe(1);
  } finally { rmSync(MEMORY_HITS_FILE, { force: true }); m.stop(); }
});

test("memSearch 退化兼容：无 sidecar/无 createdAt → 纯相似度序（旧注入行为不变）；不存在的 sidecar 文件不报错", async () => {
  rmSync(MEMORY_HITS_FILE, { force: true }); // 确保干净起点（防御并发残留）
  const m = mockMem0({
    searchResults: [
      { id: "b1", memory: "相似度最高", score: 0.9 },
      { id: "b2", memory: "次高", score: 0.85 },
      { id: "b3", memory: "最低", score: 0.5 },
    ],
  });
  try {
    const hits = await memSearch(memCfgOfUrl(`http://127.0.0.1:${m.server.port}`), "测试");
    expect(hits.map((h) => h.id)).toEqual(["b1", "b2", "b3"]); // 顺序逐位一致
    expect(memoryHitsOf("b1")?.hits).toBe(1); // 退化只影响排序，计数照常
  } finally { rmSync(MEMORY_HITS_FILE, { force: true }); m.stop(); }
});

test("memList 透出：每条附 hits 与 weight（召回×时效；weight 与 query 无关）", async () => {
  const now = Date.now();
  writeFileSync(MEMORY_HITS_FILE, JSON.stringify({ "wl-1": { hits: 5, firstSeen: now - 86_400_000 } }));
  const m = mockMem0({
    allMemories: [
      { id: "wl-1", memory: "高频约定", metadata: { at: new Date(now - 86_400_000).toISOString() } },
      { id: "wl-2", memory: "零召回新条" },
    ],
  });
  try {
    const page = await memList(memCfgOfUrl(`http://127.0.0.1:${m.server.port}`), { page: 1, pageSize: 50 });
    const hit = page.items.find((x) => x.id === "wl-1")!;
    expect(hit.hits).toBe(5);
    expect(hit.weight).toBeCloseTo(1.5 * (30 / 31), 2); // ageDays=1：1.5×0.968
    const bare = page.items.find((x) => x.id === "wl-2")!;
    expect(bare.hits).toBe(0);
    expect(bare.weight).toBeCloseTo(30 / 75, 5); // 无召回且无时间 → 中性老龄 45 天衰减因子 0.4（存量不豁免）
  } finally { rmSync(MEMORY_HITS_FILE, { force: true }); m.stop(); }
});
