// wal-log.ts — 排队消息 WAL（write-ahead log）：按会话串行的 JSONL 追加日志
//
// 背景（Wa-PiAgent 2026-12-01 事故，同根因）：walRemove 是「读全量→过滤→写回」，walAppend 是 append。
// 两者各自独立时：ack 刚读完全量准备写回，此时另一条入队 append 落盘；ack 的写回基于旧快照，
// 把刚 append 的那条覆盖掉——或者反过来，已 ack 的条目在并发的 append 方写回时复活。
// 重启后复活的条目被重投 → 已完成的对话重跑一遍。
//
// 修法：所有写操作进同一条按 key 的 Promise 链；每个操作都是「读全量→改→临时文件+rename」。
// 代价：每次入队多一次全量读写。队列长度是个位数，可以接受。
//
// 与 agent.ts 解耦：这里不碰 sessions / queues，纯文件操作，可独立 import 做单测（D4）。
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

export interface WalEntry { id: string; [k: string]: unknown }

/** 文件名清洗：key 里的非 [A-Za-z0-9_-] 全部换成 _。不同 key 可能撞同一个文件名（见 agent.ts 的 pendingFileOf 同款逻辑）。 */
// 同为「单射」清洗（保留 CJK）：pending WAL 文件名按 key 落盘，逐字折叠会让同长度中文名的会话共用一个
// WAL 文件（restore 回灌时按条目内容里的 key 重投，跨 key 互串）。与 core/history.ts 的规则保持一致。
// CC-3 导出纯清洗片段供落盘目录名复用（tool-result-spill 的 artifacts 子目录），walFileName 在其上加后缀。
export const walKeySlug = (key: string) => key.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, "_");
export const walFileName = (key: string) => `${walKeySlug(key)}.jsonl`;

// 每个 key 的写链。链尾空闲时回收，map 不增长。
const chains = new Map<string, Promise<void>>();

function serialize<T>(key: string, fn: () => T): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  chains.set(key, tail);
  void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return run;
}

function readAll(file: string): WalEntry[] {
  if (!existsSync(file)) return [];
  const out: WalEntry[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try { const e = JSON.parse(t) as WalEntry; if (e && typeof e.id === "string") out.push(e); } catch { /* 损坏行跳过 */ }
  }
  return out;
}

/** 原子写全部条目：临时文件 + rename，读方永远看不到半行 */
function writeAll(file: string, entries: WalEntry[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, entries.length ? `${entries.map((e) => JSON.stringify(e)).join("\n")}\n` : "");
  renameSync(tmp, file);
}

/** 读出某 key 的全部条目（不加锁：读的是 rename 之前的完整旧文件或完整新文件） */
export function walList(dir: string, key: string): WalEntry[] {
  try { return readAll(join(dir, walFileName(key))); } catch { return []; }
}

/** 入队：追加一条。进写链，与 remove/clear 串行。 */
export function walAppend(dir: string, key: string, entry: WalEntry): Promise<void> {
  return serialize(key, () => { writeAll(join(dir, walFileName(key)), [...readAll(join(dir, walFileName(key))), entry]); });
}

/** 确认消费 / 移除：按 id 删一条。幂等：不存在静默返回。 */
export function walRemove(dir: string, key: string, id: string): Promise<void> {
  return serialize(key, () => {
    const file = join(dir, walFileName(key));
    const list = readAll(file);
    if (!list.some((e) => e.id === id)) return;
    writeAll(file, list.filter((e) => e.id !== id));
  });
}

/** 清空某 key 的全部条目（用户明确放弃排队消息 / 删除会话时） */
export function walClear(dir: string, key: string): Promise<void> {
  return serialize(key, () => { try { rmSync(join(dir, walFileName(key)), { force: true }); } catch {} });
}

/** 等某 key 上排队的写操作全部落盘（测试与关停时用） */
export function walFlush(key: string): Promise<void> {
  return chains.get(key) ?? Promise.resolve();
}

/** 等所有 key 的写操作落盘 */
export async function walFlushAll(): Promise<void> {
  await Promise.all([...chains.values()]);
}
