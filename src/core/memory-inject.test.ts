// memory-inject.test.ts — G4 记忆/知识按角色裁剪（治理计划 §6：只读/写角色注入差异化；tester/logbot 不注入知识库全量索引）
import { describe, expect, test } from "bun:test";
import { memoryQueryFor, injectsKnowledgeIndex, knowledgeIndexBlock } from "./memory-inject";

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

// ---------- G4 遗留（BATCH-EXEC-2026-12-10 任务 1.5）：developer 工单级知识索引过滤 ----------
describe("knowledgeIndexBlock：developer 按工单相关过滤知识索引", () => {
  const idx = [
    "## 功能索引",
    "",
    "- [登录](src/auth/login.md)：账号密码登录与 session 签发",
    "",
    "- [支付回调](src/pay/callback.md)：微信/支付宝回调验签",
    "",
    "- [报表导出](src/report/export.md)：Excel 导出与异步任务",
  ].join("\n");
  const full = `<knowledge-index>\n${idx}\n</knowledge-index>\n\n`;
  const entryCount = (s: string) => (s.match(/^- \[/gm) ?? []).length;

  test("非 developer 角色带工单上下文：全量，行为不变（范围外角色不受影响）", () => {
    expect(knowledgeIndexBlock("analyst", idx, { title: "登录", project: "hlkcrm" })).toBe(full);
  });

  test("developer 无工单上下文：回退全量（向后兼容）", () => {
    expect(knowledgeIndexBlock("developer", idx)).toBe(full);
    expect(knowledgeIndexBlock("developer", idx, {})).toBe(full);
    // 仅工单号不产关键词（工单号在知识条目里无区分度）→ 全量
    expect(knowledgeIndexBlock("developer", idx, { ticketId: "HLKCRM-1234" })).toBe(full);
  });

  test("developer 有工单上下文：条数下降且相关条目保留", () => {
    const out = knowledgeIndexBlock("developer", idx, { title: "登录页改造", project: "hlkcrm" });
    expect(entryCount(out)).toBe(1); // 全量 3 条 → 只留「登录」
    expect(out).toContain("账号密码登录");
    expect(out).not.toContain("支付回调");
    expect(out).not.toContain("报表导出");
    expect(out).toContain("<knowledge-index>");
  });

  test("fe-developer 同 developer 口径（frontend 工单 developing 绑 fe-developer）", () => {
    const out = knowledgeIndexBlock("fe-developer", idx, { title: "支付回调验签修复" });
    expect(entryCount(out)).toBe(1);
    expect(out).toContain("支付回调");
  });

  test("developer 过滤为空：回退全量并在注入块内注明", () => {
    const out = knowledgeIndexBlock("developer", idx, { title: "量子纠缠调试", project: "qubit" });
    expect(entryCount(out)).toBe(3); // 全量不丢
    expect(out).toContain("回退的全量索引");
  });

  test("developer 全命中：与现状全量块逐字一致", () => {
    expect(knowledgeIndexBlock("developer", idx, { title: "登录 支付 报表", project: "hlkcrm" })).toBe(full);
  });

  test("空索引文本：返回空串（与现状『文件不存在不注入』衔接）", () => {
    expect(knowledgeIndexBlock("developer", "", { title: "登录" })).toBe("");
    expect(knowledgeIndexBlock("developer", "  \n  ")).toBe("");
  });
});

describe("knowledgeIndexBlock：items≤1 无从过滤全量回退分支", () => {
  test("单条目索引（无空行分隔，items=1）：带工单上下文也全量回退，不误删内容", () => {
    // 条目间无空行 → split(/\n\s*\n/) 只有一块 → items.length===1，无从按相关性过滤
    const single = "- [登录](src/auth/login.md)：账号密码登录与 session 签发\n- [支付回调](src/pay/callback.md)：验签";
    const full = `<knowledge-index>\n${single}\n</knowledge-index>\n\n`;
    expect(knowledgeIndexBlock("developer", single, { title: "登录", project: "hlkcrm" })).toBe(full); // 逐字全量
    expect(knowledgeIndexBlock("fe-developer", single, { title: "支付回调" })).toBe(full); // fe 同口径
  });

  test("零条目索引（全是 # 结构段，items=0）：全量回退，结构段原样保留", () => {
    const onlyHeaders = "## 功能索引\n\n### 后端\n";
    const full = `<knowledge-index>\n${onlyHeaders}\n</knowledge-index>\n\n`;
    expect(knowledgeIndexBlock("developer", onlyHeaders, { title: "登录" })).toBe(full);
  });

  test("单条目回退与两台条目相关路径的边界：恰好 2 条目时不再走 items≤1 分支", () => {
    // 2 条目且都命中 → 全命中逐字全量（走 hits===items 分支，不是 items≤1 分支）——两条路径输出一致但归属不同
    const two = "- [登录](a.md)：登录\n\n- [支付](b.md)：支付";
    expect(knowledgeIndexBlock("developer", two, { title: "登录 支付" }))
      .toBe(`<knowledge-index>\n${two}\n</knowledge-index>\n\n`);
    // 2 条目只中 1 条 → 走过滤路径：只留命中条目（证明 items≥2 时过滤真实生效）
    const filtered = knowledgeIndexBlock("developer", two, { title: "登录" });
    expect(filtered).toContain("登录");
    expect(filtered).not.toContain("支付");
  });
});
