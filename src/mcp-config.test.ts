import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { listMcp, toggleMcp } from "./mcp-config";

test("MCP toggle persists to project workspace config", () => {
  const dir = mkdtempSync(join(tmpdir(), "team-pi-mcp-"));
  const file = join(dir, "workspace.json");
  writeFileSync(file, JSON.stringify({ mcp: [{ name: "docs", path: "/x.ts", enabled: true, env: "TOKEN" }] }));

  expect(listMcp(file)[0].enabled).toBe(true);
  toggleMcp(file, "docs", false);
  expect(listMcp(file)[0].enabled).toBe(false);
  expect(JSON.parse(readFileSync(file, "utf8")).mcp[0].enabled).toBe(false);
});

test("MCP toggle rejects unknown connector", () => {
  const dir = mkdtempSync(join(tmpdir(), "team-pi-mcp-"));
  const file = join(dir, "workspace.json");
  writeFileSync(file, JSON.stringify({ mcp: [] }));
  expect(() => toggleMcp(file, "missing", true)).toThrow("未知 MCP");
});
