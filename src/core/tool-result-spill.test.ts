// tool-result-spill.test.ts — CC-3 频道会话工具结果落盘扩展单测
// 用假 pi 捕获 tool_result 处理器直调（同 inline-extensions.test.ts 的 capture 写法）；落盘走系统临时目录，afterAll 统一清理。
import { afterAll, beforeEach, afterEach, expect, test } from "bun:test";
import { mkdtempSync as realMkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolResultSpillExtension, toolResultSpillForSession } from "./tool-result-spill";

function capture(ext: { factory: (pi: any) => void }) { let h: (e: any) => any = () => undefined; ext.factory({ on: (_ev: string, f: (e: any) => any) => { h = f; } }); return h; }
const big = ("日志行".repeat(10) + "\n").repeat(1500); // 约 13.5 万字节

// 临时目录登记（shim 保留简报测试原文的 mkdtempSync 调用），测试结束统一清理，不在仓库留文件
const tmpDirs: string[] = [];
const mkdtempSync = (prefix: string) => { const d = realMkdtempSync(prefix); tmpDirs.push(d); return d; };
afterAll(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

// 落盘成功/失败各打一行 console 日志（源码行为，已另行验证）——测试里静掉，保持输出干净；用例结束还原
const realLog = console.log, realError = console.error;
beforeEach(() => { console.log = () => {}; console.error = () => {}; });
afterEach(() => { console.log = realLog; console.error = realError; });

test("超过阈值：只留前 2048 字节（行边界、不切坏多字节字符）+ 说明；全文落盘与原文一致", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spill-"));
  const h = capture(toolResultSpillExtension("wecom:测试频道:u1:assistant", { spillDir: dir }));
  const r: any = await h({ toolCallId: "t1", toolName: "testlog_search", input: { q: "x" }, content: [{ type: "text", text: big }], isError: false });
  const kept = r.content[0].text;
  expect(Buffer.byteLength(kept.split("\n\n…（结果过长已截断")[0], "utf8")).toBeLessThanOrEqual(2048);
  expect(kept).toContain("全文已保存：");
  const file = kept.match(/全文已保存：(.+?)。/)![1];
  expect(readFileSync(file, "utf8").endsWith(big)).toBe(true);
  expect(() => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(kept, "utf8"))).not.toThrow();
});
test("不超过阈值 / 含图片 / 带 structuredContent / 非频道会话 → 不动", async () => {
  const h = capture(toolResultSpillExtension("wecom:测试频道:u1:assistant", { spillDir: mkdtempSync(join(tmpdir(), "spill-")) }));
  expect(await h({ toolCallId: "t", toolName: "read", input: {}, content: [{ type: "text", text: "短结果" }], isError: false })).toBeUndefined();
  expect(await h({ toolCallId: "t", toolName: "x", input: {}, content: [{ type: "image", data: "…", mimeType: "image/png" }], isError: false })).toBeUndefined();
  expect(await h({ toolCallId: "t", toolName: "x", input: {}, content: [{ type: "text", text: big }], structuredContent: { ok: true }, isError: false })).toBeUndefined();
  expect(toolResultSpillForSession("HLKCRM-1:developer")).toEqual([]);
  expect(toolResultSpillForSession("wecom:测试频道:u1:assistant")).toHaveLength(1);
});

// ---- 边界回归用例（审查沉淀：恰好阈值 / 无换行长行 / 多字节跨界 / 多块合计 / isError / 写失败 / 文件头） ----
const newSpill = () => capture(toolResultSpillExtension("wecom:测试频道:u1:assistant", { spillDir: mkdtempSync(join(tmpdir(), "spill-")) }));

 test("恰好等于阈值 8192 字节 → 不改写；8193 字节 → 触发落盘", async () => {
  const h = newSpill();
  expect(await h({ toolCallId: "e1", toolName: "exact", input: {}, content: [{ type: "text", text: "x".repeat(8192) }], isError: false })).toBeUndefined();
  const r: any = await h({ toolCallId: "e2", toolName: "exact", input: {}, content: [{ type: "text", text: "x".repeat(8193) }], isError: false });
  expect(r.content[0].text).toContain("结果过长已截断");
});
test("无换行的超长行：找不到回退换行 → 保留码点截断本身，不切坏多字节字符", async () => {
  const h = newSpill();
  const text = "日".repeat(3000); // 3 字节/字 = 9000B，2048 截断点落在第 683 个字的中间
  const r: any = await h({ toolCallId: "e3", toolName: "nonl", input: {}, content: [{ type: "text", text }], isError: false });
  const head = r.content[0].text.split("\n\n…（结果过长已截断")[0];
  expect(head.lastIndexOf("\n")).toBe(-1); // 全文无换行，没有行边界可回退
  expect(Buffer.byteLength(head, "utf8")).toBeLessThanOrEqual(2048);
  expect(() => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(head, "utf8"))).not.toThrow();
});
test("emoji（4 字节）横跨截断点 → 回退到字符起始字节，保留段是合法 UTF-8", async () => {
  const h = newSpill();
  const text = "a".repeat(2046) + "👍".repeat(2000); // 2048 字节截断点落在第一个 emoji 的延续字节上
  const r: any = await h({ toolCallId: "e4", toolName: "emoji_tool", input: {}, content: [{ type: "text", text }], isError: false });
  const head = r.content[0].text.split("\n\n…（结果过长已截断")[0];
  expect(Buffer.byteLength(head, "utf8")).toBe(2046); // 回退到 emoji 起始之前
  expect(() => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(head, "utf8"))).not.toThrow();
});
test("多个 text 块按合计字节数判定，落盘为拼接后的全文", async () => {
  const h = newSpill();
  const r: any = await h({ toolCallId: "e5", toolName: "multi", input: {}, content: [{ type: "text", text: "a".repeat(5000) }, { type: "text", text: "b".repeat(5000) }], isError: false });
  expect(r.content[0].text).toContain("共 10000 字符");
  const file = r.content[0].text.match(/全文已保存：(.+?)。/)![1];
  expect(readFileSync(file, "utf8").endsWith("a".repeat(5000) + "b".repeat(5000))).toBe(true);
});
test("isError: true 的过大结果同样落盘（错误不豁免）", async () => {
  const h = newSpill();
  const r: any = await h({ toolCallId: "e6", toolName: "boom", input: {}, content: [{ type: "text", text: "e".repeat(9000) }], isError: true });
  expect(r.content[0].text).toContain("全文已保存：");
});
test("落盘失败（spillDir 指向已存在文件之下）→ 返回 undefined，原文不改写", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spill-"));
  const blocker = join(dir, "occupied");
  writeFileSync(blocker, "占位", "utf8"); // 目录位置被文件占用，其下建目录必失败
  const h = capture(toolResultSpillExtension("wecom:测试频道:u1:assistant", { spillDir: join(blocker, "sub") }));
  expect(await h({ toolCallId: "e7", toolName: "failcase", input: {}, content: [{ type: "text", text: "z".repeat(9000) }], isError: false })).toBeUndefined();
});
test("落盘文件头三行元信息 + 空行 + 原文", async () => {
  const h = newSpill();
  const body = "w".repeat(9000);
  const r: any = await h({ toolCallId: "e8", toolName: "head_check", input: { q: "头格式" }, content: [{ type: "text", text: body }], isError: false });
  const file = r.content[0].text.match(/全文已保存：(.+?)。/)![1];
  const raw = readFileSync(file, "utf8");
  const sep = raw.indexOf("\n\n");
  expect(raw.slice(0, sep).split("\n")).toEqual([
    "# tool: head_check",
    expect.stringMatching(/^# args: \{"q":"头格式"\}$/),
    expect.stringMatching(/^# at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/),
  ]);
  expect(raw.slice(sep + 2)).toBe(body); // 空行之后即原文，逐字节一致
});
