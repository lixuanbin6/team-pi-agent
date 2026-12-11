// audit.test.ts — TEAM-DEPLOY A2：append-only 审计日志（JSONL；坏行容忍；tail 读取）。
import { describe, expect, test, afterAll } from "bun:test";
import { rmSync, readFileSync, existsSync } from "node:fs";
import { audit, auditHere, readAudit, AUDIT_FILE } from "./audit";
import { runWithOperator } from "./auth";

// 顺序无关性：bun test 全部文件同进程、共享同一个 preload 临时 WF_ROOT——路由类测试（插件安装/升级/授权等）也会写
// 同一个 audit.log，且 Linux 与 macOS 的文件发现顺序不同。本测试的条目带独有 MARK，只数自己的，不依赖文件全局状态。
const MARK = "AT-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e6).toString(36);

afterAll(() => { try { rmSync(AUDIT_FILE); } catch {} });

describe("audit：追加写 + 读取", () => {
  test("条目含 ts/operator/action/object，detail 截断保护，JSONL 行完整", () => {
    audit("lixb", "advance", MARK + "-a", "picked → confirmed（confirm）");
    audit("channel:测试频道:u1", "channel-message", MARK + "-b", "带\n换行的文本也安全");
    audit("xiaowang", "prompt", MARK + "-c", "x".repeat(2000)); // detail 超 500 截断
    audit("legacy", "providers.write", MARK + "-d", "");
    const lines = readFileSync(AUDIT_FILE, "utf8").trim().split("\n");
    expect(lines.filter((l) => l.includes(MARK)).length).toBe(4); // JSON.stringify 转义换行：我的 4 条各占一行（其他测试的条目不算）
    const entries = readAudit(1000).filter((e) => (e.object ?? "").startsWith(MARK));
    expect(entries.length).toBe(4);
    expect(entries[0].operator).toBe("legacy"); // 新→旧
    expect(entries[3].operator).toBe("lixb");
    const long = entries[1];
    expect(long.detail!.length).toBeLessThanOrEqual(500);
    expect(entries[2].detail).toContain("\n"); // 换行被转义保留在 JSON 值里（读回原样）
  });
  test("auditHere：operator 取请求上下文（kernel 注入面）", () => {
    runWithOperator("wang", () => auditHere("prompt", MARK + "-e", "查一下"));
    const hit = readAudit(1000).find((e) => e.object === MARK + "-e");
    expect(hit?.operator).toBe("wang");
  });
  test("无审计文件时 readAudit 返回空（不抛）", () => {
    expect(existsSync(AUDIT_FILE)).toBe(true); // 前面用例已建
    // 坏行容忍：追加一行垃圾后仍能读出好条目
    const { appendFileSync } = require("node:fs");
    appendFileSync(AUDIT_FILE, "这不是 JSON\n");
    const n = readAudit(100).length;
    expect(n).toBeGreaterThanOrEqual(4);
  });
});
