// auth.test.ts — TEAM-DEPLOY A1：一人一 token 鉴权（operators.json 解析/timing-safe 登录/请求闸/操作者上下文/per-user authPath）。
// operators.json 与 auth-* 文件都落在 preload 指向的临时 WF_ROOT/AGENT_DIR，不碰生产目录。
import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  OPERATORS_FILE, loadOperators, authMode, resolveOperator, verifyLogin,
  authGate, runWithOperator, currentOperator, isLegacyOperator, authPathFor, LEGACY_OPERATOR, isExemptPath,
} from "./auth";

const sandbox = join(tmpdir(), `auth-test-${process.pid}-${Date.now()}`);
mkdirSync(sandbox, { recursive: true });

// operators.json 落临时 WF_ROOT（路径在模块加载期已按 env 固化——preload 指向的临时目录，这里只能覆盖其内容）
const opFile = OPERATORS_FILE;
const writeOps = (entries: unknown) => { writeFileSync(opFile, JSON.stringify(entries)); };

afterAll(() => { try { rmSync(opFile); } catch {} rmSync(sandbox, { recursive: true, force: true }); });

const req = (headers: Record<string, string> = {}, url = "http://x/tickets", method = "GET") =>
  new Request(url, { method, headers });

describe("loadOperators：operators.json 解析与清洗", () => {
  test("合法条目保留；缺字段/非法 name 过滤（非法字符进不了分支名/文件名）", () => {
    writeOps([
      { name: "lixb", token: "t-lixb" },
      { name: "wang er", token: "t2" },      // 空格非法
      { name: "", token: "t3" },              // 空名
      { name: "ok_name-2", token: "" },       // 空 token
      { name: "../evil", token: "t4" },       // 路径注入
      null, "str",                             // 垃圾条目
      { name: "xiaowang", token: "t-wang" },
    ]);
    const ops = loadOperators();
    expect(ops.map((o) => o.name).sort()).toEqual(["lixb", "xiaowang"]);
    expect(ops.find((o) => o.name === "lixb")!.token).toBe("t-lixb");
  });
  test("文件缺失/写坏/非数组 = 空（fail-open for bootstrap，启动横幅明示）", () => {
    try { rmSync(opFile); } catch {}
    expect(loadOperators()).toEqual([]);
    writeOps("{ 坏 JSON");
    expect(loadOperators()).toEqual([]);
    writeOps({ name: "对象不是数组" });
    expect(loadOperators()).toEqual([]);
  });
});

describe("authMode：off / bootstrap / on 三态（P-3：用户层是唯一身份源）", () => {
  test("TEAM_PI_AUTH=off 强制关；无用户=bootstrap；有用户=on（operators.json 不再影响判定）", () => {
    const prev = process.env.TEAM_PI_AUTH;
    // 并行全量测试：user-store 单例可能已被其他文件换成内存替身——重置回真实文件库（迁移才能触发）
    const { setDb } = require("./user-store") as { setDb: (d: unknown) => void };
    setDb(null);
    writeOps([{ name: "lixb", token: "t1" }]); // operators.json 写入 → user-store 迁移入库
    process.env.TEAM_PI_AUTH = "off";
    expect(authMode()).toBe("off");
    process.env.TEAM_PI_AUTH = "on";
    // P-3 语义：operators.json 存在 → user-store 自动迁移入库（lixb）→ 有用户 = on（迁移特性保留）
    expect(authMode()).toBe("on");
    try { rmSync(opFile); } catch { /* P-3：user-store 迁移已归档该文件（.migrated-*）——ENOENT 是迁移特性 */ }
    // 用户已入库（迁移持久）→ 仍 on：用户层是唯一判定源，删 operators.json 不影响已有用户
    expect(authMode()).toBe("on");
    if (prev === undefined) delete process.env.TEAM_PI_AUTH; else process.env.TEAM_PI_AUTH = prev;
  });
});

describe("resolveOperator / verifyLogin：timing-safe 解出身份", () => {
  test("P-3：operators.json token 不再解析（用户层/legacy_tokens 唯一身份源）；错 token/无 header → null", () => {
    writeOps([{ name: "lixb", token: "secret-token-1" }]);
    expect(resolveOperator(req({ authorization: "Bearer secret-token-1" }))).toBeNull(); // 双轨退役：operators.json 原路关闭
    expect(resolveOperator(req({ authorization: "Bearer wrong" }))).toBeNull();
    expect(resolveOperator(req({}))).toBeNull();
    expect(resolveOperator(req({ authorization: "Basic abc" }))).toBeNull(); // 非 Bearer 不认
  });
  test("SSE 场景：P-3 后 operators.json token 关闭 → ?token= 也 null", () => {
    expect(resolveOperator(req({}, "http://x/events?token=secret-token-1"))).toBeNull();
    expect(resolveOperator(req({}, "http://x/events?token=bad"))).toBeNull();
  });
  test("verifyLogin：P-3 纯密码路径（token 双因子退役）", () => {
    writeOps([{ name: "lixb", token: "t-abc" }]);
    expect(verifyLogin("lixb", "t-abc")).toBe(false);
    expect(verifyLogin("lixb", "t-xyz")).toBe(false);
    expect(verifyLogin("ghost", "t-abc")).toBe(false);
    expect(verifyLogin("", "")).toBe(false);
  });
});

describe("authGate：请求闸（鉴权 on 时无/错 token 401）", () => {
  test("豁免面：/ 与 /ui*（登录页在其中）与 POST /auth/login 放行", () => {
    writeOps([{ name: "lixb", token: "t1" }]);
    expect(isExemptPath("/", "GET")).toBe(true);
    expect(isExemptPath("/ui/index.html", "GET")).toBe(true);
    expect(isExemptPath("/auth/login", "POST")).toBe(true);
    expect(isExemptPath("/auth/login", "GET")).toBe(false);
    expect(isExemptPath("/tickets", "GET")).toBe(false);
    const g = authGate("GET", "/ui/index.html", req({}));
    expect(g.pass).toBe(true);
  });
  test("无 token → 401（结构化错误，含登录引导）；带对 token → pass + operator 注入", () => {
    writeOps([{ name: "lixb", token: "t1" }]);
    const denied = authGate("GET", "/state", req({}));
    expect(denied.pass).toBe(false);
    if (!denied.pass) {
      expect(denied.response.status).toBe(401);
    }
    const ok = authGate("GET", "/state", req({ authorization: "Bearer t1" }));
    // P-3：operators.json token 已退役（迁移成 legacy_tokens 入库的是「写 ops 时的值」——本测试的 t1 在迁移后应经 legacy_tokens 解析）
    expect(ok.pass).toBe(true); // t1 已被 user-store 迁移进 legacy_tokens → resolveToken 命中
    if (ok.pass) expect(ok.operator).toBe("lixb");
  });
});

describe("operator 上下文：AsyncLocalStorage 沿 await 链传播", () => {
  test("runWithOperator 内 currentOperator 命中；上下文外缺省 legacy；嵌套/异步保持", async () => {
    expect(currentOperator()).toBe(LEGACY_OPERATOR);
    const out = await runWithOperator("lixb", async () => {
      await new Promise((r) => setTimeout(r, 5)); // 跨 await 不丢
      return currentOperator();
    });
    expect(out).toBe("lixb");
    expect(currentOperator()).toBe(LEGACY_OPERATOR); // 出了上下文回 legacy
    // null/undefined → legacy（无登录的本地调试）
    expect(runWithOperator(null, () => currentOperator())).toBe(LEGACY_OPERATOR);
    // 嵌套：内层覆盖、外层恢复
    const nested = runWithOperator("a", () => `${runWithOperator("b", () => currentOperator())}|${currentOperator()}`);
    expect(nested).toBe("b|a");
  });
  test("isLegacyOperator：空/legacy → true（沿用全局 auth.json，单人模式不变）", () => {
    expect(isLegacyOperator("legacy")).toBe(true);
    expect(isLegacyOperator(null)).toBe(true);
    expect(isLegacyOperator(undefined)).toBe(true);
    expect(isLegacyOperator("lixb")).toBe(false);
  });
});

describe("authPathFor：per-user auth 文件（A3）", () => {
  test("legacy → 全局 auth.json；operator → AGENT_DIR/auth-{operator}.json；非法名拒绝", () => {
    const legacyPath = authPathFor("legacy");
    expect(legacyPath).toBe(authPathFor(null));
    expect(legacyPath.endsWith("auth.json")).toBe(true);
    const p = authPathFor("lixb");
    expect(p).toContain("auth-lixb.json");
    expect(() => authPathFor("../evil")).toThrow(/非法 operator/);
  });
});
