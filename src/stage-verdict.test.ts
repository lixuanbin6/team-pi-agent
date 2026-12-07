import { describe, expect, test } from "bun:test";
import { gateFailNote, resolveVerdict } from "./stage-verdict";

describe("resolveVerdict：闸门阶段拿不到有效结论一律 FAIL", () => {
  test("模型报错 → FAIL，即使回复里残留上一轮的 PASS", () => {
    // 这正是线上缺陷的形态：execStage 取到的是同一会话上一轮的旧回复
    const r = resolveVerdict({ reply: "VERDICT: PASS\nTests run: 42, Failures: 0, Errors: 0", error: "429 Too Many Requests" }, true);
    expect(r.verdict).toBe("FAIL");
    if (r.verdict === "FAIL") expect(r.reason).toContain("429");
  });
  test("空回复 → FAIL", () => {
    const r = resolveVerdict({ reply: "" }, true);
    expect(r.verdict).toBe("FAIL");
  });
  test("只有空白字符的回复 → FAIL", () => {
    expect(resolveVerdict({ reply: "  \n\t " }, true).verdict).toBe("FAIL");
  });
  test("有正文但没有 VERDICT 行 → FAIL（不再默认放行）", () => {
    const r = resolveVerdict({ reply: "我看了一下代码，改动不大，应该没问题。" }, true);
    expect(r.verdict).toBe("FAIL");
    if (r.verdict === "FAIL") expect(r.reason).toContain("VERDICT");
  });
  test("VERDICT 写成了别的词（OK / PENDING）→ FAIL", () => {
    expect(resolveVerdict({ reply: "VERDICT: OK" }, true).verdict).toBe("FAIL");
    expect(resolveVerdict({ reply: "VERDICT: PENDING" }, true).verdict).toBe("FAIL");
  });
});

describe("resolveVerdict：有效结论照常解析", () => {
  test("VERDICT: PASS", () => {
    expect(resolveVerdict({ reply: "done\nVERDICT: PASS", error: "" }, true)).toEqual({ verdict: "PASS" });
  });
  test("VERDICT: FAIL 照常是 FAIL（不附加原因）", () => {
    expect(resolveVerdict({ reply: "VERDICT: FAIL" }, true)).toEqual({ verdict: "FAIL" });
  });
  test("中文冒号 + 多空格照常认（输入法差异不放松判定强度）", () => {
    expect(resolveVerdict({ reply: "VERDICT：  PASS" }, true).verdict).toBe("PASS");
    expect(resolveVerdict({ reply: "VERDICT ：FAIL" }, true).verdict).toBe("FAIL");
  });
  test("小写 verdict/pass 有意不认——闸门宁可严不可松，误判方向是安全的（→ FAIL，停在原地）", () => {
    const r = resolveVerdict({ reply: "verdict：  pass" }, true);
    expect(r.verdict).toBe("FAIL");
    // 模型转述别人的结论（"上一轮 verdict: pass"）不得获得放行资格
    expect(resolveVerdict({ reply: "上一次审查结论是 verdict: pass，这次我还没看" }, true).verdict).toBe("FAIL");
  });
  test("有错误标记但同时有有效的 FAIL 结论 → 仍是 FAIL（结论优先于错误）", () => {
    const r = resolveVerdict({ reply: "VERDICT: FAIL\n用例 3 未通过", error: "x" }, true);
    expect(r.verdict).toBe("FAIL");
  });
});

describe("resolveVerdict：非闸门阶段行为不变", () => {
  test("没有 VERDICT 行 → undefined（不凭空造出 FAIL）", () => {
    expect(resolveVerdict({ reply: "设计文档已写好" }, false)).toEqual({ verdict: undefined });
  });
  test("有 VERDICT 行 → 照常带出（兼容 cased 阶段产物里引用前序结论）", () => {
    expect(resolveVerdict({ reply: "VERDICT: PASS" }, false).verdict).toBe("PASS");
  });
  test("非闸门阶段模型报错 → 不判 FAIL（该阶段不靠 VERDICT 流转）", () => {
    expect(resolveVerdict({ reply: "", error: "boom" }, false).verdict).toBeUndefined();
  });
});

describe("gateFailNote", () => {
  test("文案包含原因与「停在当前阶段」的处置说明", () => {
    const note = gateFailNote("回复中没有 VERDICT: PASS|FAIL 结论行");
    expect(note).toContain("[机器闸]");
    expect(note).toContain("VERDICT: PASS|FAIL 结论行");
    expect(note).toContain("停在当前阶段");
  });
});
