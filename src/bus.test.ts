// bus.test.ts — D5：SSE 帧的请求 id（rid）
//
// 验证三件事：
//   1. 在请求上下文里发出的帧带 rid；上下文外发出的帧【没有】rid 字段（不是 null）。
//   2. 并发上下文互不串（这是用 AsyncLocalStorage 而非模块级变量的全部理由）。
//   3. 客户端自带 id 的校验：只接受形态合规的，其余一律重新生成（防日志注入）。
//
// 注意：bus.emit 会把结构事件落到 EVENTS_DIR（= WF_ROOT/events）。WF_ROOT 在 core/paths 的模块加载期读取，
// 而全量 `bun test` 时多个文件共享进程——本文件自己设 env 可能已经晚了（2026-12-07 实际写穿过生产台账 11 行）。
// 现在由 bunfig.toml 的 preload（scripts/test-preload.ts）统一在一切之前把目录指到临时位置；
// 下面第一件事是【断言】它生效了：若 WF_ROOT 仍指向生产，宁可测试失败，也不许写台账。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const iso = process.env.PI_WORKFLOWS_ROOT ?? "";
if (!iso || iso.startsWith(`${process.env.HOME}/.pi/`)) {
  throw new Error(`bus.test.ts 拒绝运行：PI_WORKFLOWS_ROOT=${JSON.stringify(iso)} 不是隔离目录（bunfig.toml 的 preload 没生效？）`);
}

const bus = await import("./core/bus");

let unsub: (() => void) | null = null;
let frames: Record<string, unknown>[] = [];
beforeAll(() => {
  unsub = bus.subscribe((frame) => { try { frames.push(JSON.parse(frame.replace(/^data: /, ""))); } catch { /* ignore */ } });
});
afterAll(() => { unsub?.(); }); // 临时目录由 preload 创建、交给系统清理；测试文件不删别人建的目录

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
async function settle(n = 6) { for (let i = 0; i < n; i++) await tick(); }

describe("emit：请求 id 的传播", () => {
  test("上下文内的帧带 rid；上下文外的帧没有 rid 字段", () => {
    frames = [];
    bus.emit({ type: "done", key: "k" });                                   // 上下文外
    bus.runWithRequestId("r-test-1", () => bus.emit({ type: "done", key: "k" })); // 上下文内
    expect(frames).toHaveLength(2);
    expect("rid" in frames[0]).toBe(false);
    expect(frames[0].rid).toBeUndefined();
    expect(frames[1].rid).toBe("r-test-1");
  });

  test("沿 await 链传播（路由处理函数是 async 的）", async () => {
    frames = [];
    await bus.runWithRequestId("r-chain", async () => {
      await tick();
      await Promise.resolve().then(() => {}).finally(() => {});
      bus.emit({ type: "done", key: "k" });
    });
    expect(frames.map((f) => f.rid)).toEqual(["r-chain"]);
  });

  test("并发上下文互不串：两个请求交错执行，各拿各的 rid", async () => {
    frames = [];
    const work = (rid: string, n: number) => bus.runWithRequestId(rid, async () => {
      for (let i = 0; i < n; i++) { bus.emit({ type: "done", key: rid, i }); await tick(); }
    });
    await Promise.all([work("req-A", 3), work("req-B", 3)]);
    const a = frames.filter((f) => f.key === "req-A").map((f) => f.rid);
    const b = frames.filter((f) => f.key === "req-B").map((f) => f.rid);
    expect(a).toEqual(["req-A", "req-A", "req-A"]);
    expect(b).toEqual(["req-B", "req-B", "req-B"]);
  });

  test("上下文结束后恢复为空，不会泄漏到之后的帧", async () => {
    frames = [];
    await bus.runWithRequestId("r-leak", async () => { await settle(2); });
    bus.emit({ type: "done", key: "after" });
    expect("rid" in frames[0]).toBe(false);
    expect(bus.currentRequestId()).toBeNull();
  });

  test("台账也带 rid，且与帧一致（排查时两边能对上）", () => {
    frames = [];
    bus.runWithRequestId("r-log", () => bus.emit({ type: "done", key: "k" }));
    const dir = join(iso, "events");
    const lines = readdirSync(dir).filter((f) => f.endsWith(".jsonl"))
      .flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean))
      .map((l) => JSON.parse(l));
    const mine = lines.filter((l) => l.rid === "r-log");
    expect(mine).toHaveLength(1);
    expect(mine[0].key).toBe("k");
    expect(frames[0].rid).toBe("r-log");
  });
});

describe("newRequestId / normalizeRequestId", () => {
  test("生成的 id 唯一且形态合规（能被自己的校验接受）", () => {
    const ids = new Set(Array.from({ length: 200 }, () => bus.newRequestId()));
    expect(ids.size).toBe(200);
    for (const id of ids) {
      expect(id).toMatch(/^r\d+-[a-z0-9]{4}$/);
      expect(bus.normalizeRequestId(id)).toBe(id);
    }
  });

  test("客户端自带 id：合规的沿用，其余重新生成", () => {
    expect(bus.normalizeRequestId("trace-abc_01")).toBe("trace-abc_01");
    expect(bus.normalizeRequestId("A".repeat(64))).toBe("A".repeat(64));
    // 注意字符串 "null" 不在坏值里：它形态合规（字母组成），是一个合法的追踪 id；只有真正的 null/undefined 才返回 null
    for (const bad of ["", "   ", "has space", "line\nbreak", "x".repeat(65), "中文", "a/b?c#d", undefined, null]) {
      expect(bus.normalizeRequestId(bad as string | null | undefined)).toBeNull();
    }
  });
});
