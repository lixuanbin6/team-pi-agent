import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listWorkspaces } from "./core/workspace";
import { alignToolDecls, unavailableToolsNote } from "./core/agent";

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

test("alignToolDecls：bash→safe_bash 映射 + 缺失工具识别", () => {
  const declared = ["bash", "browser_open", "browser_snapshot", "edit", { name: "bash", ask: true }, "read"];
  const actual = ["safe_bash", "edit", "read", "find", "ask_user"];
  const { available, missing } = alignToolDecls(declared, actual);
  expect(available).toEqual(["safe_bash", "edit", "read"]);
  expect(missing).toEqual(["browser_open", "browser_snapshot"]);
});

test("alignToolDecls：全可用时 missing 为空", () => {
  const { missing } = alignToolDecls(["bash", "read", "browser_open"], ["safe_bash", "read", "browser_open"]);
  expect(missing).toEqual([]);
});

test("unavailableToolsNote：有缺失才生成告知段", () => {
  const note = unavailableToolsNote(["browser_open", "browser_snapshot"]);
  expect(note).toContain("browser_open");
  expect(note).toContain("不要尝试");
  expect(unavailableToolsNote([])).toBe("");
});
