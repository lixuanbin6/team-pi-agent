// workspace.test.ts — listWorkspaces 过滤（自 src/tools-align.test.ts 迁移：用例归属 workspace 域，与工具对齐无关）
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listWorkspaces } from "./workspace";

test("listWorkspaces 过滤隐藏文件——.DS_Store 不再冒充智能体工作区", () => {
  const root = mkdtempSync(join(tmpdir(), "ws-"));
  mkdirSync(join(root, "projects", "demo"), { recursive: true });
  writeFileSync(join(root, "projects", "demo", "workspace.json"), "{}");
  mkdirSync(join(root, "agents", "ops"), { recursive: true });
  writeFileSync(join(root, "agents", "ops", "workspace.json"), "{}");
  writeFileSync(join(root, "agents", ".DS_Store"), "junk");
  mkdirSync(join(root, "agents", ".hidden"), { recursive: true });
  const list = listWorkspaces(root);
  expect(list.some((w) => w.name === "demo" && w.kind === "project")).toBe(true);
  expect(list.some((w) => w.name === "ops" && w.kind === "agent")).toBe(true);
  expect(list.some((w) => w.name.startsWith("."))).toBe(false);
});
