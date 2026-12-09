import { describe, expect, test } from "bun:test";
import { buildFixLoopPrompt, parseClassification } from "./risk-classification";

describe("parseClassification：定性结论解析", () => {
  test("标准形态：英文冒号 + 枚举值（大小写不敏感）", () => {
    expect(parseClassification("CLASSIFICATION: INDEX")).toBe("INDEX");
    expect(parseClassification("CLASSIFICATION: CODE")).toBe("CODE");
    expect(parseClassification("CLASSIFICATION: BOTH")).toBe("BOTH");
    expect(parseClassification("CLASSIFICATION: INCONCLUSIVE")).toBe("INCONCLUSIVE");
    expect(parseClassification("classification: both")).toBe("BOTH");
  });

  test("中文冒号兼容（模型常见变体）", () => {
    expect(parseClassification("CLASSIFICATION：CODE")).toBe("CODE");
  });

  test("在长报告中间也能找到（5020 实况：结论在第 33 行）", () => {
    const report = Array.from({ length: 32 }, (_, i) => `填充行 ${i}`).join("\n") + "\n**CLASSIFICATION: BOTH**（索引为主），置信度高。";
    expect(parseClassification(report)).toBe("BOTH");
  });

  test("找不到返回 null（不是猜）", () => {
    expect(parseClassification("")).toBeNull();
    expect(parseClassification(null)).toBeNull();
    expect(parseClassification("四步闭环完成，报告 v4 已写入两处。")).toBeNull();
    expect(parseClassification("CLASSIFICATION 行缺失的报告正文")).toBeNull();
  });

  test("值不在枚举内返回 null——拼错的值必须可见地失败，不能猜", () => {
    for (const bad of ["CLASSIFICATION: CODE_ONLY", "CLASSIFICATION: index ", "CLASSIFICATION: 5020", "CLASSIFICATION: unknown"]) {
      const got = parseClassification(bad);
      // "index " 带尾随空格能匹配 INDEX（\s* 已吃掉）；这里只断言真正不在枚举里的
      if (bad === "CLASSIFICATION: index ") { expect(got).toBe("INDEX"); continue; }
      expect(got).toBeNull();
    }
  });

  test("带 ** 加粗包裹的结论（5020 报告实况是 **CLASSIFICATION: BOTH**）", () => {
    expect(parseClassification("**CLASSIFICATION: BOTH**（索引为主 + 两处代码谓词问题），置信度高。")).toBe("BOTH");
  });
});

describe("buildFixLoopPrompt：修码注入文案", () => {
  test("有报告路径：引用路径让 developer 自己读全文（报告可能超长，内联摘要不可靠）", () => {
    const p = buildFixLoopPrompt({ id: "HLKCRM-5019", classification: "BOTH", reportPath: "/x/docs/risk-reports/HLKCRM-5019/风险定性.md" });
    expect(p).toContain("定性结论：BOTH");
    expect(p).toContain("风险定性.md");
    expect(p).toContain("hotfix/<修复要点英文>_lixb");
    expect(p).toContain("【自动注入】");
  });

  test("无报告路径：退化为内联摘要（截断到 1200）", () => {
    const p = buildFixLoopPrompt({ id: "IT-X", classification: "CODE", reportExcerpt: "长".repeat(2000) });
    expect(p).toContain("定性报告摘要：");
    expect(p.length).toBeLessThan(2000 + 600);
  });

  test("结论缺失：如实写 INCONCLUSIVE，不假装有结论", () => {
    const p = buildFixLoopPrompt({ id: "IT-X", classification: null, reportPath: "/r.md" });
    expect(p).toContain("INCONCLUSIVE");
  });

  test("INDEX 是 DBA 路径，不该进修码——文案里明确要求停止并回报", () => {
    const p = buildFixLoopPrompt({ id: "IT-X", classification: "INDEX", reportPath: "/r.md" });
    expect(p).toContain("停止并回报");
  });
});
