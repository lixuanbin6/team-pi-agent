// yunxiao-write.business-error.test.ts — 云效写操作审计：业务级失败（MCP result.isError）不得记成成功
// 背景：批次 1 审查项——StdioMcp.callTool 不看 result.isError，云效业务级失败（配额/权限/校验）也会落一条「成功」审计。
// 修复：callToolResult 带 isError 返回；审计条目加 ok 字段，失败记 ok:false + 「未成功」+ 原因；旧 callTool 调用面行为不变。
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StdioMcp, auditYunxiaoWrite } from "./yunxiao-write";

const withWindow = async (fn: () => Promise<void>) => {
  const prev = process.env.YUNXIAO_TOKEN_UNTIL;
  process.env.YUNXIAO_TOKEN_UNTIL = String(Date.now() + 60_000); // 写窗口内，绕过草稿闸（本测试只验 isError 透传）
  try { await fn(); } finally { if (prev === undefined) delete process.env.YUNXIAO_TOKEN_UNTIL; else process.env.YUNXIAO_TOKEN_UNTIL = prev; }
};

describe("callToolResult：业务级失败必须可见", () => {
  test("isError:true → isError=true；旧 callTool 仍只回文本（行为不变）", async () => withWindow(async () => {
    const mcp = new StdioMcp();
    (mcp as any).ready = async () => {};
    (mcp as any).rpc = async () => ({ result: { isError: true, content: [{ type: "text", text: "配额不足" }] } });
    expect(await mcp.callToolResult("create_work_item", {})).toEqual({ text: "配额不足", isError: true });
    expect(await mcp.callTool("create_work_item", {})).toBe("配额不足");
  }));

  test("isError 缺省 → isError=false（成功）", async () => withWindow(async () => {
    const mcp = new StdioMcp();
    (mcp as any).ready = async () => {};
    (mcp as any).rpc = async () => ({ result: { content: [{ type: "text", text: '{"id":"1"}' }] } });
    expect(await mcp.callToolResult("create_work_item", {})).toEqual({ text: '{"id":"1"}', isError: false });
  }));
});

describe("审计条目 ok 字段", () => {
  test("失败记 ok:false + 未成功 + 原因；成功 ok:true 且无「未成功」", () => {
    const dir = mkdtempSync(join(tmpdir(), "yx-audit-"));
    try {
      auditYunxiaoWrite({ action: "yunxiao.create", ticketId: "HLKCRM-1", objectId: "123", title: "t", ok: false, note: "配额不足" }, dir);
      auditYunxiaoWrite({ action: "yunxiao.update", ticketId: "HLKCRM-1", objectId: "123", title: "" }, dir);
      const lines = readFileSync(join(dir, "audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines).toHaveLength(2);
      expect(lines[0].ok).toBe(false);
      expect(String(lines[0].detail)).toContain("未成功");
      expect(String(lines[0].detail)).toContain("配额不足");
      expect(lines[1].ok).toBe(true);
      expect(String(lines[1].detail)).not.toContain("未成功");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
