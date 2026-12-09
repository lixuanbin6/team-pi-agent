// meta.test.ts — F1-3 知识库穿越检查（safeInsideBase 纯函数）
// 背景：旧实现 `full.startsWith(pathResolve(base))` 有两个洞：
//   1) 同前缀兄弟目录（base=/repo，p=../repo-evil → /repo-evil".startsWith("/repo") === true）
//   2) base 内 symlink 指向 repo 外（词法归序看不出来）
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { safeInsideBase } from "./meta";

const root = join(tmpdir(), `meta-safe-test-${process.pid}-${Date.now()}`);
const base = join(root, "repo");
const outside = join(root, "repo-evil");
// macOS /var → /private/var：safeInsideBase 返回 realpath，断言基准也取 realpath（含 root 整链）
const realBase = () => realpathSync(base);

beforeAll(() => {
  mkdirSync(join(base, "docs"), { recursive: true });
  writeFileSync(join(base, "docs", "a.md"), "x");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.md"), "evil");
  symlinkSync(outside, join(base, "docs", "evil-link")); // base 内 symlink 指向 repo 外
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("safeInsideBase：穿越/symlink 双防线", () => {
  test("正常路径：放行", () => {
    expect(safeInsideBase(base, "docs")).toBe(join(realBase(), "docs"));
    expect(safeInsideBase(base, "docs/a.md")).toBe(join(realBase(), "docs/a.md"));
    expect(safeInsideBase(base, "")).toBe(realBase()); // 根自身合法
  });

  test("../ 穿越到兄弟目录：拒绝（旧 startsWith 放行的洞）", () => {
    expect(safeInsideBase(base, "../repo-evil")).toBeNull();
    expect(safeInsideBase(base, "../")).toBeNull();
  });

  test("深层 ../ 穿越到 tmp 外层：拒绝", () => {
    expect(safeInsideBase(base, "../../etc")).toBeNull();
    expect(safeInsideBase(base, "docs/../../../etc/passwd")).toBeNull();
  });

  test("绝对路径注入：按 base 重解后仍受控（base 内）放行 / base 外拒绝", () => {
    expect(safeInsideBase(base, outside)).toBeNull();
    expect(safeInsideBase(base, join(base, "docs"))).toBe(join(realBase(), "docs"));
  });

  test("base 内 symlink 指向 repo 外：realpath 复验拒绝", () => {
    expect(safeInsideBase(base, "docs/evil-link")).toBeNull();
    expect(safeInsideBase(base, "docs/evil-link/secret.md")).toBeNull();
  });

  test("目标不存在：无 symlink 组件时按字面放行（交上层 existsSync 处理）", () => {
    // 不存在 → realpath ENOENT → 按字面（词法归序）路径放行，不经过 /private/var realpath 改写
    expect(safeInsideBase(base, "docs/不存在.md")).toBe(join(base, "docs/不存在.md"));
  });
});
