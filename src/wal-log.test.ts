import { describe, expect, test, beforeEach, afterAll } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { walAppend, walClear, walList, walRemove, walFlush } from "./wal-log";

// 隔离沙箱
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "wal-log-")); });
afterAll(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });

// ---------- 旧实现（内联复刻 agent.ts 修复前的 walAppend / walRemove，作为对照组）----------
const fileName = (key: string) => join(dir, `${key.replace(/[^a-zA-Z0-9_\-]/g, "_")}.jsonl`);
function oldWalAppend(key: string, entry: any) {
  appendFileSync(fileName(key), JSON.stringify(entry) + "\n");
}
function oldWalRemove(key: string, id: string) {
  const f = fileName(key);
  if (!existsSync(f)) return;
  const lines = readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((x: any) => x.id !== id);
  const tmp = f + ".tmp"; writeFileSync(tmp, lines.map((x) => JSON.stringify(x)).join("\n") + (lines.length ? "\n" : "")); renameSync(tmp, f);
}
// 把旧实现的「读」和「写」拆开，制造交错窗口——这正是同步代码在两次调用之间被事件循环切开的形态
function oldWalRemoveSplit(key: string, id: string): { read: () => void; write: () => void } {
  let lines: any[] = [];
  return {
    read: () => { const f = fileName(key); lines = existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((x: any) => x.id !== id) : []; },
    write: () => { const f = fileName(key); const tmp = f + ".tmp"; writeFileSync(tmp, lines.map((x) => JSON.stringify(x)).join("\n") + (lines.length ? "\n" : "")); renameSync(tmp, f); },
  };
}

describe("对照组：旧实现（append + 独立读改写）在交错时丢消息", () => {
  test("ack 读完全量后、写回前，一条入队 append 落盘 → 该入队被 ack 的写回覆盖丢失", () => {
    oldWalAppend("k", { id: "a", text: "A" });
    oldWalAppend("k", { id: "b", text: "B" });
    const rm = oldWalRemoveSplit("k", "a");
    rm.read();                       // ack 读到 [b]（已过滤掉 a）
    oldWalAppend("k", { id: "c", text: "C" }); // 此刻入队 c，append 落盘 → 文件是 [b, c]
    rm.write();                      // ack 用旧快照 [b] 整体写回 → c 丢失
    const ids = readFileSync(fileName("k"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).id);
    expect(ids).toEqual(["b"]);      // c 没了——这就是 Wa 12-01 事故的形态
  });
});

describe("新实现：同一写链串行，交错不丢不复活", () => {
  test("ack 与入队并发 300 次（Wa 事故复现的同一场景）：最终 WAL 与内存队列完全一致", async () => {
    const key = "k";
    // 内存队列是真源：所有操作先改内存再写 WAL，WAL 必须与之一致
    const mem: string[] = [];
    await walAppend(dir, key, { id: "a0", text: "A0" }); mem.push("a0");
    let seq = 0;
    const ops: Promise<void>[] = [];
    for (let i = 0; i < 300; i++) {
      if (i % 2 === 0) { const id = `n${seq++}`; mem.push(id); ops.push(walAppend(dir, key, { id, text: id })); }
      else if (mem.length) { const id = mem.shift()!; ops.push(walRemove(dir, key, id)); }
    }
    await Promise.all(ops);
    await walFlush(key);
    const disk = walList(dir, key).map((e) => e.id);
    expect(disk.sort()).toEqual([...mem].sort());
    expect(new Set(disk).size).toBe(disk.length); // 没有重复（复活会表现为重复）
  });

  test("ack 已完成的条目不会在后续并发入队中复活", async () => {
    const key = "k2";
    await walAppend(dir, key, { id: "x", text: "X" });
    await walAppend(dir, key, { id: "y", text: "Y" });
    const ack = walRemove(dir, key, "x");
    const more = [1, 2, 3].map((i) => walAppend(dir, key, { id: `z${i}`, text: `Z${i}` }));
    await Promise.all([ack, ...more]);
    await walFlush(key);
    const ids = walList(dir, key).map((e) => e.id);
    expect(ids).not.toContain("x");
    expect(ids).toEqual(["y", "z1", "z2", "z3"]); // 顺序也保持
  });

  test("remove 幂等：不存在的 id 静默返回", async () => {
    await walAppend(dir, "k3", { id: "a", text: "A" });
    await walRemove(dir, "k3", "nope");
    expect(walList(dir, "k3").map((e) => e.id)).toEqual(["a"]);
    await walRemove(dir, "k3", "a");
    await walRemove(dir, "k3", "a"); // 再删一次
    expect(walList(dir, "k3")).toEqual([]);
  });

  test("不同 key 互不阻塞、互不干扰", async () => {
    await Promise.all([walAppend(dir, "p", { id: "1", text: "p" }), walAppend(dir, "q", { id: "1", text: "q" })]);
    expect(walList(dir, "p")).toHaveLength(1);
    expect(walList(dir, "q")).toHaveLength(1);
  });

  test("clear 清空整个 key", async () => {
    await walAppend(dir, "k4", { id: "a", text: "A" });
    await walAppend(dir, "k4", { id: "b", text: "B" });
    await walClear(dir, "k4");
    expect(walList(dir, "k4")).toEqual([]);
  });

  test("损坏行跳过，不阻塞整队列；原子写不留 .tmp 残留", async () => {
    await walAppend(dir, "k5", { id: "a", text: "A" });
    appendFileSync(join(dir, "k5.jsonl"), "{not json\n");
    await walAppend(dir, "k5", { id: "b", text: "B" });
    expect(walList(dir, "k5").map((e) => e.id)).toEqual(["a", "b"]);
    const leftovers = Array.from(new Bun.Glob("*.tmp-*").scanSync({ cwd: dir, onlyFiles: true }));
    expect(leftovers).toEqual([]);
  });
});
