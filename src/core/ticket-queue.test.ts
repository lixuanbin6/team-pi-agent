// ticket-queue.test.ts — 消息队列编排：入队/交付/暂停/死会话保护/WAL 兜底（自 core/agent.ts 拆出的 ticket-queue.ts 针对性单测）
// 目录隔离：PI_WORKFLOWS_ROOT 由 bunfig preload 指到临时目录（PENDING_DIR=WF_ROOT/pending、历史=WF_ROOT/history）。
// key 用随机后缀：bun test 单进程共享模块级 Map/PENDING_DIR，避免用例间串队。
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createTicketQueue, toImages, saveAttachment, saveImageAttachment, sniffImageMime, lastActiveAt } from "./ticket-queue";
import { lastPlanOf } from "./plan-card";
import { loadHist } from "./history";
import { WF_ROOT } from "./paths";
import { walList } from "../wal-log";

const PENDING_DIR = join(WF_ROOT, "pending");
const uniq = (p: string) => `${p}-${Math.random().toString(36).slice(2, 8)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// walRemove/walClear 是 fire-and-forget 串行写：轮询等磁盘追平内存队列
async function until(fn: () => boolean, timeout = 2000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeout) throw new Error("until: timeout");
    await sleep(10);
  }
}
// 最小 mock 会话：waitForIdle 立即落定；prompt 记录交付文本。agent.state 结构满足 maybeCompactBeforeSend 早退（contextWindow=0）
function mkSession(delivered: string[]): AgentSession {
  return {
    agent: { state: { isStreaming: false, model: { contextWindow: 0 } } },
    waitForIdle: async () => {},
    prompt: async (text: string) => { delivered.push(text); },
  } as any;
}

describe("入队与 WAL 兜底", () => {
  test("enqueueQueued：内存队列与 pending WAL 同步落盘；新工厂实例（=进程重启）restorePendingFromWal 回灌", async () => {
    const q1 = createTicketQueue({ sessions: new Map() });
    const key = uniq("tq-wal");
    q1.enqueueQueued(key, "第一条");
    q1.enqueueQueued(key, "第二条");
    expect(q1.pendingQueue(key).map((m) => m.text)).toEqual(["第一条", "第二条"]);
    await until(() => walList(PENDING_DIR, key).length === 2);
    // 进程重启语义：全新工厂实例（queues Map 为空）从 WAL 回灌
    const q2 = createTicketQueue({ sessions: new Map() });
    q2.restorePendingFromWal();
    expect(q2.pendingQueue(key).map((m) => m.text)).toEqual(["第一条", "第二条"]);
    expect(q2.pendingQueue(key).every((m) => m.id && typeof m.text === "string")).toBe(true);
    q2.clearQueued(key);
  });
  test("回灌跳过坏条目（缺 key/id/text 的行不进队列）", async () => {
    const { mkdirSync, appendFileSync } = await import("node:fs");
    mkdirSync(PENDING_DIR, { recursive: true });
    const key = uniq("tq-bad");
    const q = createTicketQueue({ sessions: new Map() });
    q.enqueueQueued(key, "好条目");
    await until(() => walList(PENDING_DIR, key).length === 1);
    appendFileSync(join(PENDING_DIR, `${key}.jsonl`), JSON.stringify({ id: "x", text: "无 key 字段" }) + "\n"); // 坏条目
    const q2 = createTicketQueue({ sessions: new Map() });
    q2.restorePendingFromWal();
    expect(q2.pendingQueue(key).map((m) => m.text)).toEqual(["好条目"]);
    q2.clearQueued(key);
  });
});

describe("drainQueue 交付语义", () => {
  test("按序交付：appendHist 进历史、lastPlanOf 删（新回合不复用旧计划）、WAL 撤、队列清空", async () => {
    const sessions = new Map();
    const q = createTicketQueue({ sessions });
    const key = uniq("tq-drain");
    const delivered: string[] = [];
    const session = mkSession(delivered);
    sessions.set(key, session);
    lastPlanOf.set(key, { title: "旧计划", steps: [{ n: 1, text: "a" }] }); // 上一张卡
    const id1 = q.enqueueQueued(key, "插话一");
    const id2 = q.enqueueQueued(key, "插话二");
    q.drainQueue(key, session);
    await until(() => delivered.length === 2);
    expect(delivered).toEqual(["插话一", "插话二"]); // 先到先发
    expect(q.pendingQueue(key)).toEqual([]);         // 队列清空
    expect(lastPlanOf.has(key)).toBe(false);         // 排队消息下队 = 新回合
    await until(() => walList(PENDING_DIR, key).length === 0); // 交付即 ack，WAL 撤（不自动重发防双回复）
    expect(loadHist(key).filter((m) => m.who === "user").map((m) => m.text)).toContain("插话一");
    expect(lastActiveAt.get(key)).toBeGreaterThan(0); // 交付刷新活性（reap 依据）
    void id1; void id2;
  });
  test("带图消息：images 参数透传给 session.prompt（data URI 剥头 + png mime）", async () => {
    const sessions = new Map();
    const q = createTicketQueue({ sessions });
    const key = uniq("tq-img");
    let got: any = undefined;
    const session = {
      agent: { state: { isStreaming: false, model: { contextWindow: 0 } } },
      waitForIdle: async () => {},
      prompt: async (_text: string, opts?: any) => { got = opts; },
    } as any;
    sessions.set(key, session);
    q.enqueueQueued(key, "看图", "data:image/png;base64,aGVsbG8=");
    q.drainQueue(key, session);
    await until(() => got !== undefined);
    expect(got.images[0]).toEqual({ type: "image", data: "aGVsbG8=", mimeType: "image/png" });
    await until(() => walList(PENDING_DIR, key).length === 0);
  });
  test("停止=暂停：paused drain 退出循环，消息原地保留；resume 后「立即」恢复投递", async () => {
    const sessions = new Map();
    const q = createTicketQueue({ sessions });
    const key = uniq("tq-pause");
    const delivered: string[] = [];
    const session = mkSession(delivered);
    sessions.set(key, session);
    expect(q.isQueuePaused(key)).toBe(false);
    q.pauseQueue(key);
    expect(q.isQueuePaused(key)).toBe(true);
    q.enqueueQueued(key, "暂停期间入队");
    q.drainQueue(key, session);
    await sleep(150);
    expect(delivered).toEqual([]);            // 暂停不投递
    expect(q.pendingQueue(key).length).toBe(1); // 原地保留
    q.resumeQueue(key);
    q.drainQueue(key, session); // POST /queue/run 语义：立即恢复
    await until(() => delivered.length === 1);
    expect(delivered).toEqual(["暂停期间入队"]);
    expect(q.isQueuePaused(key)).toBe(false);
  });
  test("死会话保护：会话表无 key → 绝不灌进死会话，消息留队列+WAL 等重投", async () => {
    const sessions = new Map(); // 刻意不放入 key
    const q = createTicketQueue({ sessions });
    const key = uniq("tq-dead");
    const delivered: string[] = [];
    const session = mkSession(delivered);
    q.enqueueQueued(key, "投给重建后的会话");
    q.drainQueue(key, session);
    await sleep(150);
    expect(delivered).toEqual([]);
    expect(q.pendingQueue(key).length).toBe(1);
    await until(() => walList(PENDING_DIR, key).length === 1);
    // 重建后（sessions 重新持有 key）再 drain → 交付
    sessions.set(key, session);
    q.drainQueue(key, session);
    await until(() => delivered.length === 1);
    expect(delivered).toEqual(["投给重建后的会话"]);
  });
  test("drain 重入互斥：draining 中再次 drainQueue 是 no-op（不并发双投）", async () => {
    const sessions = new Map();
    const q = createTicketQueue({ sessions });
    const key = uniq("tq-reentry");
    let n = 0;
    const session = {
      agent: { state: { isStreaming: false, model: { contextWindow: 0 } } },
      waitForIdle: async () => { await sleep(80); },
      prompt: async () => { n++; },
    } as any;
    sessions.set(key, session);
    q.enqueueQueued(key, "只投一次");
    q.drainQueue(key, session);
    q.drainQueue(key, session); // 同 key 第二次调用应被 draining 挡住
    await until(() => n === 1);
    await sleep(120);
    expect(n).toBe(1);
  });
});

describe("队列卡管理操作", () => {
  test("removeQueued：内存 + WAL 同步删（steer 摘除/卡片移除共用）", async () => {
    const q = createTicketQueue({ sessions: new Map() });
    const key = uniq("tq-rm");
    const id1 = q.enqueueQueued(key, "A");
    q.enqueueQueued(key, "B");
    q.removeQueued(key, id1);
    expect(q.pendingQueue(key).map((m) => m.text)).toEqual(["B"]);
    await until(() => walList(PENDING_DIR, key).every((e) => e.id !== id1));
    q.clearQueued(key);
  });
  test("clearQueued：唯一下队入口——内存 + WAL 整文件清", async () => {
    const q = createTicketQueue({ sessions: new Map() });
    const key = uniq("tq-clear");
    q.enqueueQueued(key, "A");
    q.enqueueQueued(key, "B");
    q.clearQueued(key);
    expect(q.pendingQueue(key)).toEqual([]);
    await until(() => walList(PENDING_DIR, key).length === 0);
  });
});

describe("附件与图片工具", () => {
  test("toImages：png/jpeg mime 推断 + data URI 剥头；无图 undefined", () => {
    expect(toImages("data:image/png;base64,QUJD")).toEqual([{ type: "image", data: "QUJD", mimeType: "image/png" }]);
    expect(toImages("QUJD")![0]).toEqual({ type: "image", data: "QUJD", mimeType: "image/jpeg" });
    expect(toImages(undefined)).toBeUndefined();
  });
  test("saveAttachment：data URI → attachments/<yyyymmdd>/ 落盘，返回本地路径；空入参 null", async () => {
    const { readFileSync, existsSync } = await import("node:fs");
    const path = saveAttachment("data:image/png;base64,QUJDREVG");
    expect(path).not.toBeNull();
    expect(path!.endsWith(".png")).toBe(true);
    expect(existsSync(path!)).toBe(true);
    expect(readFileSync(path!).toString()).toBe("ABCDEF");
    expect(saveAttachment(undefined)).toBeNull();
  });
  test("CU-3 #3：sniffImageMime 魔数嗅探——png/jpeg/gif/webp，非图片拒绝", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]);
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]);
    expect(sniffImageMime(png)).toEqual({ mime: "image/png", ext: "png" });
    expect(sniffImageMime(jpg)).toEqual({ mime: "image/jpeg", ext: "jpg" });
    expect(sniffImageMime(gif)).toEqual({ mime: "image/gif", ext: "gif" });
    expect(sniffImageMime(webp)).toEqual({ mime: "image/webp", ext: "webp" });
    expect(sniffImageMime(Buffer.from("<svg>evil</svg>......"))).toBeNull(); // 伪装成图片的文本
    expect(sniffImageMime(Buffer.alloc(4))).toBeNull();
  });
  test("CU-3 #3：saveImageAttachment——Buffer 落盘同名规则，非图片返回 null", async () => {
    const { readFileSync, existsSync } = await import("node:fs");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const path = saveImageAttachment(png);
    expect(path).not.toBeNull();
    expect(path!.includes("attachments")).toBe(true);
    expect(existsSync(path!)).toBe(true);
    expect(readFileSync(path!).equals(png)).toBe(true);
    expect(saveImageAttachment(Buffer.from("not an image at all......"))).toBeNull();
  });
});
