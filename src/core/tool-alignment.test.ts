// tool-alignment.test.ts — 工具声明 vs 实际注册对齐（自 src/tools-align.test.ts 随代码迁移：alignToolDecls 拆至 core/tool-alignment.ts）
import { expect, test } from "bun:test";
import { alignToolDecls, unavailableToolsNote } from "./tool-alignment";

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

test("alignToolDecls：声明去重（bash 与 {name:bash} 同现只算一次）", () => {
  const { available } = alignToolDecls(["bash", { name: "bash", ask: true }], ["safe_bash"]);
  expect(available).toEqual(["safe_bash"]);
});

test("unavailableToolsNote：有缺失才生成告知段", () => {
  const note = unavailableToolsNote(["browser_open", "browser_snapshot"]);
  expect(note).toContain("browser_open");
  expect(note).toContain("不要尝试");
  expect(unavailableToolsNote([])).toBe("");
});
