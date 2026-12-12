// memory-hits.test.ts — §1 重要性评分：召回计数 sidecar（原子写/容错）与重排纯函数（TODO-MEMORY-UPGRADE §1）
// bun test preload 把 WF_ROOT 指向临时目录 → memory-hits.json 落临时区，不碰生产；测试用独立 id 前缀 wh-，
// 结束后清文件，避免污染同进程其他测试文件的 memSearch 退化断言。
import { describe, expect, test, afterAll } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MEMORY_HITS_FILE, memoryHitsOf, readAllMemoryHits, recordMemoryHits } from "./memory-hits";
import { ageDaysOf, rerankByWeight, weightFactor, wideFetchLimit, HITS_CAP, UNKNOWN_AGE_DAYS } from "./memory-inject";

afterAll(() => rmSync(MEMORY_HITS_FILE, { force: true })); // 还原无 sidecar 状态

const DAY = 86_400_000;

describe("memory-hits：sidecar 原子写与读取", () => {
  test("空批量不产生文件；批量累加去重，落盘为唯一正式文件（临时文件已 rename 消失）", () => {
    rmSync(MEMORY_HITS_FILE, { force: true });
    recordMemoryHits([]);
    expect(existsSync(MEMORY_HITS_FILE)).toBe(false);
    recordMemoryHits(["wh-a", "wh-a", "wh-b"]); // 同批重复 id 只计一次
    expect(existsSync(MEMORY_HITS_FILE)).toBe(true);
    const residue = readdirSync(dirname(MEMORY_HITS_FILE)).filter((f) => f.startsWith("memory-hits.json.") && f.endsWith(".tmp"));
    expect(residue).toEqual([]); // tmp 已 rename 走：无残留半写文件
    expect(readFileSync(MEMORY_HITS_FILE, "utf8")).toContain("\"wh-a\"");
  });

  test("二次召回累加且 firstSeen 不变；memoryHitsOf 读回 {hits, firstSeen}，未知/空 id 返回 null", () => {
    const first = memoryHitsOf("wh-a")!;
    expect(first.hits).toBe(1);
    expect(first.firstSeen).toBeGreaterThan(0);
    recordMemoryHits(["wh-a"]);
    const second = memoryHitsOf("wh-a")!;
    expect(second.hits).toBe(2);
    expect(second.firstSeen).toBe(first.firstSeen); // 首召时间不随累加漂移（时效衰减锚点）
    expect(memoryHitsOf("wh-never")).toBeNull();
    expect(memoryHitsOf("")).toBeNull();
  });

  test("容错：坏 JSON 不炸（读=空、写=重建）；JSON 数组同样回退空表", () => {
    mkdirSync(dirname(MEMORY_HITS_FILE), { recursive: true });
    writeFileSync(MEMORY_HITS_FILE, "{oops 坏掉的 json");
    expect(memoryHitsOf("wh-a")).toBeNull(); // 读坏文件不炸
    expect(readAllMemoryHits()).toEqual({});
    expect(() => recordMemoryHits(["wh-c"])).not.toThrow(); // 写前读坏文件不炸
    expect(memoryHitsOf("wh-c")?.hits).toBe(1); // 重建成功
    writeFileSync(MEMORY_HITS_FILE, "[]");
    expect(readAllMemoryHits()).toEqual({}); // 非平面对象回退空表
    expect(() => recordMemoryHits(["wh-d"])).not.toThrow();
    expect(memoryHitsOf("wh-d")?.hits).toBe(1);
  });
});

describe("rerankByWeight：finalScore = score × 召回 × 时效（纯函数）", () => {
  test("有召回的老条目赢过同分无召回的新条目", () => {
    const now = Date.now();
    const out = rerankByWeight(
      [{ id: "wh-new", score: 0.8 }, { id: "wh-old", score: 0.8 }],
      { "wh-old": { hits: 5, firstSeen: now - DAY } },
      now,
    );
    expect(out.map((x) => x.id)).toEqual(["wh-old", "wh-new"]); // 0.8×1.5×~0.97 > 0.8×1×1
    expect(out[0].finalScore).toBeGreaterThan(out[1].finalScore);
  });

  test("时效衰减：老条目即使分高也沉底（30/(30+ageDays)）", () => {
    const now = Date.now();
    const out = rerankByWeight(
      [{ id: "wh-stale", score: 0.9, createdAt: new Date(now - 400 * DAY).toISOString() }, { id: "wh-fresh", score: 0.5, createdAt: new Date(now).toISOString() }],
      {},
      now,
    );
    expect(out.map((x) => x.id)).toEqual(["wh-fresh", "wh-stale"]); // 0.5 > 0.9×30/430≈0.063
  });

  test("召回封顶 20（×3.0 上限）；ageDays 缺失按 0；createdAt 坏值回退 firstSeen", () => {
    expect(weightFactor(HITS_CAP, 0)).toBe(3);
    expect(weightFactor(100, 0)).toBe(3); // 超 20 封顶
    expect(weightFactor(0, 0)).toBe(1);
    expect(ageDaysOf(undefined, undefined)).toBe(UNKNOWN_AGE_DAYS); // 存量无时间戳 → 中性老龄 45 天（审查修复：按 0 会永不衰减、反压新条目）
    expect(weightFactor(0, ageDaysOf(undefined, undefined))).toBeCloseTo(30 / 75, 5); // 存量衰减因子 0.4，新条目不再被压制
    const now = Date.now();
    expect(ageDaysOf("not-a-date", now - 2 * DAY, now)).toBeCloseTo(2, 5); // createdAt 坏 → firstSeen
    expect(ageDaysOf(new Date(now - DAY).toISOString(), undefined, now)).toBeCloseTo(1, 5);
    expect(ageDaysOf(new Date(now + DAY).toISOString(), undefined, now)).toBe(0); // 未来时间钳 0
  });

  test("退化兼容：无 sidecar/无 createdAt → 各条同乘中性老龄因子，顺序保持 mem0 原序（纯相似度）", () => {
    const items = [{ id: "b1", score: 0.9 }, { id: "b2", score: 0.85 }, { id: "b3", score: 0.5 }];
    const out = rerankByWeight(items, {});
    expect(out.map((x) => x.id)).toEqual(["b1", "b2", "b3"]);
    const neutral = weightFactor(0, UNKNOWN_AGE_DAYS);
    expect(out.map((x) => x.finalScore)).toEqual(items.map((x) => x.score! * neutral)); // 同因子等比缩放，不改变相对序
    expect(rerankByWeight(items.map((x) => ({ ...x, score: undefined })), {}).map((x) => x.id)).toEqual(["b1", "b2", "b3"]); // 无 score 也稳定不重排
  });

  test("存量偏置修复：无时间戳存量靠召回爬回——零召回存量不再压过有召回的存量", () => {
    const out = rerankByWeight(
      [{ id: "wh-legacy-cold", score: 0.8 }, { id: "wh-legacy-hot", score: 0.8 }],
      { "wh-legacy-hot": { hits: 2 } }, // 均无时间戳（评分上线前存量）：同乘 0.4
    );
    expect(out.map((x) => x.id)).toEqual(["wh-legacy-hot", "wh-legacy-cold"]); // 1.2×0.4=0.48 > 1×0.4=0.4，召回次数决定爬升
  });

  test("wideFetchLimit：3 倍宽召回、封顶 30；非正数入参钳到 1 再倍增", () => {
    expect(wideFetchLimit(6)).toBe(18);
    expect(wideFetchLimit(20)).toBe(30);
    expect(wideFetchLimit(0)).toBe(3); // max(1,0)=1 → 1×3
  });
});
