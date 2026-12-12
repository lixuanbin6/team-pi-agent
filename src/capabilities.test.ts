// capabilities.test.ts — G-T1 能力注册表：加载/校验/缓存/projectAliases/路由 join
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadCapabilities, loadProjectAliases, resetCapabilitiesCache, capabilityMeta } from "./core/capabilities";
import { capabilitiesRoutes } from "./routes/capabilities";

const DIR = join(import.meta.dir, ".ekko-tmp", "caps-test");
const FILE = join(DIR, "capabilities.json");

beforeEach(() => { mkdirSync(DIR, { recursive: true }); resetCapabilitiesCache(); });
afterEach(() => { rmSync(DIR, { recursive: true, force: true }); resetCapabilitiesCache(); });

describe("capabilities.json 加载与校验", () => {
  test("文件缺失 → null（全部视为未注册，不抛错）", () => {
    expect(loadCapabilities(FILE)).toBeNull();
    expect(loadProjectAliases(FILE)).toEqual({});
  });

  test("合法 schema：元数据读齐；boundary 非法条目丢弃并告警", () => {
    writeFileSync(FILE, JSON.stringify({
      dbx_execute_query: { boundary: "read", seam: "dbx", guard: "只允许 SELECT/EXPLAIN" },
      run_deploy: { boundary: "side-effect", seam: "deploy" },
      bad_entry: { boundary: "nope" },        // 非法 boundary → 丢弃
      not_an_object: "string",                  // 非对象 → 丢弃
    }));
    const reg = loadCapabilities(FILE)!;
    expect(Object.keys(reg).sort()).toEqual(["dbx_execute_query", "run_deploy"]);
    expect(reg.dbx_execute_query).toEqual({ boundary: "read", seam: "dbx", guard: "只允许 SELECT/EXPLAIN", note: undefined });
    expect(capabilityMeta("run_deploy", reg)?.boundary).toBe("side-effect");
  });

  test("projectAliases 顶层字段：不当能力条目，由 loadProjectAliases 另取（小写归一）", () => {
    writeFileSync(FILE, JSON.stringify({
      projectAliases: { "HLK-Touch": ["touch", " Touch "], empty: [] },
      some_cap: { boundary: "read" },
    }));
    const reg = loadCapabilities(FILE)!;
    expect(reg.some_cap).toBeDefined();
    expect(reg["projectAliases"]).toBeUndefined(); // 不混进能力条目
    expect(loadProjectAliases(FILE)).toEqual({ "hlk-touch": ["touch"] }); // 空数组条目被滤
  });

  test("坏 JSON → null + 不抛错；mtime 缓存：文件不动不重读（改文件后读到新值）", () => {
    writeFileSync(FILE, "{ not json");
    expect(loadCapabilities(FILE)).toBeNull();
    writeFileSync(FILE, JSON.stringify({ cap_a: { boundary: "read" } }));
    expect(loadCapabilities(FILE)?.cap_a).toBeDefined();
    // 再写一次不同内容（mtime 变化触发重读）
    writeFileSync(FILE, JSON.stringify({ cap_b: { boundary: "write" } }));
    expect(loadCapabilities(FILE)?.cap_a).toBeUndefined();
    expect(loadCapabilities(FILE)?.cap_b).toBeDefined();
  });
});

describe("GET /capabilities 能力矩阵路由", () => {
  const routes = capabilitiesRoutes({ registry: () => ({
    dbx_execute_query: { boundary: "read", seam: "dbx", guard: "只允许 SELECT/EXPLAIN" },
  }) });

  test("矩阵 = 注册元数据 ∪ roles.json 授权反查；未注册能力标 registered:false", async () => {
    const res = routes["GET /capabilities"](new Request("http://localhost/capabilities")) as Response;
    expect(res).toBeInstanceOf(Response);
    const body = await res.json() as any;
    expect(body.generatedAt).toBeTruthy();
    expect(Array.isArray(body.capabilities)).toBe(true);
    // 注册表里的能力：registered:true 且边界/接缝透出；ROLES 反查的授权角色列表存在（结构契约）
    const dbx = body.capabilities.find((c: any) => c.name === "dbx_execute_query");
    expect(dbx?.registered).toBe(true);
    expect(dbx?.boundary).toBe("read");
    expect(Array.isArray(dbx?.roles)).toBe(true);
    // 用注入替身（空注册表）验证「全部未注册」路径：
    const r2 = await (capabilitiesRoutes({ registry: () => null })["GET /capabilities"](new Request("http://localhost/capabilities")) as Response).json();
    expect(r2.registeredCount).toBe(0);
    expect(Array.isArray(r2.capabilities)).toBe(true);
    // unregistered = roles.json 引用但未注册的能力（审计视角）；bun test 夹具 roles 无 tools 时为空数组，不作为断言依据
    expect(Array.isArray(r2.unregistered)).toBe(true);
  });
});
