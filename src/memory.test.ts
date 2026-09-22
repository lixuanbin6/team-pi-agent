import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  readMemoryGlobal, writeMemoryGlobal, readMemoryProject, writeMemoryProject,
  memScope, memCfgOf, shouldRemember,
} from "./memory";

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "team-pi-mem-"));
  return {
    globalFile: join(dir, "memory.json"),
    wsFile: join(dir, "workspace.json"),
    dir,
  };
};

test("global memory config roundtrip; missing file = disabled", () => {
  const { globalFile } = tmp();
  expect(readMemoryGlobal(globalFile).url).toBe("");
  writeMemoryGlobal(globalFile, "http://127.0.0.1:8050/");
  expect(readMemoryGlobal(globalFile).url).toBe("http://127.0.0.1:8050/");
  expect(existsSync(globalFile)).toBe(true);
});

test("project memory config roundtrip preserves sibling keys", () => {
  const { wsFile } = tmp();
  writeFileSync(wsFile, JSON.stringify({ name: "demo", mcp: [{ name: "docs", enabled: true }] }));
  writeMemoryProject(wsFile, { enabled: true, scope: "" });
  const cfg = JSON.parse(readFileSync(wsFile, "utf8"));
  expect(cfg.name).toBe("demo");
  expect(cfg.mcp).toHaveLength(1);
  expect(cfg.memory.enabled).toBe(true);
  expect(readMemoryProject(wsFile)).toEqual({ enabled: true, scope: "" });
});

test("scope resolution: empty/missing scope falls back to project name", () => {
  expect(memScope({ name: "demo", memory: { scope: "  " } })).toBe("demo");
  expect(memScope({ name: "demo" })).toBe("demo");
  expect(memScope({ name: "demo", memory: { scope: "org:x/proj:demo" } })).toBe("org:x/proj:demo");
  expect(memScope({ memory: { scope: "solo" } })).toBe("solo");
});

test("memCfgOf: null when global url missing, project disabled, or scope empty", () => {
  const { globalFile, wsFile } = tmp();
  writeFileSync(wsFile, JSON.stringify({ name: "demo" }));
  expect(memCfgOf(globalFile, wsFile)).toBeNull(); // 全局未配

  writeMemoryGlobal(globalFile, "http://m0:8050");
  expect(memCfgOf(globalFile, wsFile)).toBeNull(); // 项目未开

  writeMemoryProject(wsFile, { enabled: true, scope: "" });
  const cfg = memCfgOf(globalFile, wsFile)!;
  expect(cfg.scope).toBe("demo"); // 留空 = 项目名
  expect(cfg.url).toBe("http://m0:8050");

  writeMemoryProject(wsFile, { enabled: true, scope: "org:x/proj:demo" });
  expect(memCfgOf(globalFile, wsFile)!.scope).toBe("org:x/proj:demo");
});

test("write signal gate: explicit intent hits, progress chatter does not", () => {
  expect(shouldRemember("记住：本项目 Oracle 分页必须用 FETCH NEXT")).toBe(true);
  expect(shouldRemember("以后都先跑 bun test 再提交")).toBe(true);
  expect(shouldRemember("别再把工作区配置放进仓库")).toBe(true);
  expect(shouldRemember("纠正一下，这个字段是租户 id")).toBe(true);
  expect(shouldRemember("已提交，等待验收")).toBe(false);
  expect(shouldRemember("两仓库已提交")).toBe(false);
  expect(shouldRemember("帮我看看这个报错")).toBe(false);
});
