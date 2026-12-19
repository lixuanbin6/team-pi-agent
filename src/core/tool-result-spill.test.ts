// tool-result-spill.test.ts — CC-3 频道会话工具结果落盘扩展单测
// 用假 pi 捕获 tool_result 处理器直调（同 inline-extensions.test.ts 的 capture 写法）；落盘走系统临时目录，afterAll 统一清理。
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync as realMkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolResultSpillExtension, toolResultSpillForSession } from "./tool-result-spill";

function capture(ext: { factory: (pi: any) => void }) { let h: (e: any) => any = () => undefined; ext.factory({ on: (_ev: string, f: (e: any) => any) => { h = f; } }); return h; }
const big = ("日志行".repeat(10) + "\n").repeat(1500); // 约 13.5 万字节

// 临时目录登记（shim 保留简报测试原文的 mkdtempSync 调用），测试结束统一清理，不在仓库留文件
const tmpDirs: string[] = [];
const mkdtempSync = (prefix: string) => { const d = realMkdtempSync(prefix); tmpDirs.push(d); return d; };
afterAll(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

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
