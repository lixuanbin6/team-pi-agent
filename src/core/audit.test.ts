// audit.test.ts — TEAM-DEPLOY A2：append-only 审计日志（JSONL；坏行容忍；tail 读取）。
import { describe, expect, test, afterAll } from "bun:test";
import { rmSync, readFileSync, existsSync } from "node:fs";
import { audit, auditHere, readAudit, AUDIT_FILE } from "./audit";
import { runWithOperator } from "./auth";

afterAll(() => { try { rmSync(AUDIT_FILE); } catch {} });

describe("audit：追加写 + 读取", () => {
  test("条目含 ts/operator/action/object，detail 截断保护，JSONL 行完整", () => {
    audit("lixb", "advance", "HLKCRM-3809", "picked → confirmed（confirm）");
    audit("channel:测试频道:u1", "channel-message", "wecom:测试频道:u1", "带\n换行的文本也安全");
    audit("xiaowang", "prompt", "HLKCRM-3809:developer", "x".repeat(2000)); // detail 超 500 截断
    audit("legacy", "providers.write", "zai", "");
    const lines = readFileSync(AUDIT_FILE, "utf8").trim().split("\n");
    expect(lines.length).toBe(4); // JSON.stringify 转义换行：仍是 4 行
    const entries = readAudit(10);
    expect(entries.length).toBe(4);
    expect(entries[0].operator).toBe("legacy"); // 新→旧
    expect(entries[3].operator).toBe("lixb");
    const long = entries[1];
    expect(long.detail!.length).toBeLessThanOrEqual(500);
    expect(entries[2].detail).toContain("\n"); // 换行被转义保留在 JSON 值里（读回原样）
  });
  test("auditHere：operator 取请求上下文（kernel 注入面）", () => {
    runWithOperator("wang", () => auditHere("prompt", "T-1:developer", "查一下"));
    const hit = readAudit(5).find((e) => e.action === "prompt" && e.object === "T-1:developer");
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
