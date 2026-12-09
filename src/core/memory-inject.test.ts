// memory-inject.test.ts — G4 记忆/知识按角色裁剪（治理计划 §6：只读/写角色注入差异化；tester/logbot 不注入知识库全量索引）
import { describe, expect, test } from "bun:test";
import { memoryQueryFor, injectsKnowledgeIndex } from "./memory-inject";

describe("memoryQueryFor：query/limit 按角色语义差异化", () => {
  // 注：bun test 经 scripts/test-preload.ts 指向临时夹具（只含 explorer/readOnly=true），
  // 测试不依赖生产 roles.json——「不写生产」成立，「不依赖生产」也要成立。
  test("全局对话：通用偏好 query，4 条", () => {
    const q = memoryQueryFor("assistant", true);
    expect(q.query).toBe("长期约定 偏好 项目配置");
    expect(q.limit).toBe(4);
  });
  test("只读角色（夹具 explorer readOnly=true）：审查口径语义，4 条，不带写侧词", () => {
    const q = memoryQueryFor("explorer", false);
    expect(q.limit).toBe(4);
    expect(q.query).toContain("explorer");
    expect(q.query).toMatch(/审查|口径|约定|环境/);
    expect(q.query).not.toContain("纠偏"); // 与写角色语义区分
  });
  test("写角色（未入表/readOnly=false 缺省分支）：纠偏/工作流语义，6 条", () => {
    const q = memoryQueryFor("developer", false); // 夹具无 developer → 走写角色分支（生产 roles.json 中亦为写角色）
    expect(q.limit).toBe(6);
    expect(q.query).toContain("developer");
    expect(q.query).toContain("纠偏");
    expect(q.query).toContain("工作流");
  });
});

describe("injectsKnowledgeIndex：日志/测试类角色不注入知识库全量索引（~93 行）", () => {
  test("跳过：logbot/prodlogbot/tester/testlog", () => {
    for (const roleName of ["logbot", "prodlogbot", "tester", "testlog"]) {
      expect(injectsKnowledgeIndex(roleName)).toBe(false);
    }
  });
  test("保留：开发/分析/审查流角色", () => {
    for (const roleName of ["developer", "analyst", "reviewer", "riskbot", "explorer", "ops", "pi"]) {
      expect(injectsKnowledgeIndex(roleName)).toBe(true);
    }
  });
});
