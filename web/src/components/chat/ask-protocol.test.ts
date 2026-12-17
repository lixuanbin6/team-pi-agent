// ask-protocol 纯函数测试（2026-12-17 AskDock 一次到位改造）
import { describe, test, expect } from "vitest";
import {
  initDrafts, patchPickOption, patchPickOther, buildReplyFromDraft, allAnswered, asQuestions,
} from "./ask-protocol";
import type { AskQuestionView } from "./ask-protocol";

const Q = (over: Partial<AskQuestionView> = {}): AskQuestionView => ({
  question: "测试问题？", options: [{ label: "A" }, { label: "B", description: "说明", preview: "```code```" }], ...over,
});

describe("initDrafts", () => {
  test("每题初始空草稿", () => {
    const d = initDrafts([Q(), Q({ multiSelect: true })]);
    expect(d[0]).toEqual({ selected: [], other: false, text: "", notes: "" });
    expect(Object.keys(d)).toEqual(["0", "1"]);
  });
});

describe("patchPickOption", () => {
  test("单选替换", () => {
    let d = initDrafts([Q()])[0];
    d = patchPickOption(d, "A", false);
    expect(d.selected).toEqual(["A"]);
    d = patchPickOption(d, "B", false);
    expect(d.selected).toEqual(["B"]);
  });
  test("多选叠加与反选", () => {
    let d = initDrafts([Q({ multiSelect: true })])[0];
    d = patchPickOption(d, "A", true);
    d = patchPickOption(d, "B", true);
    expect(d.selected).toEqual(["A", "B"]);
    d = patchPickOption(d, "A", true);
    expect(d.selected).toEqual(["B"]);
  });
  test("「其他」模式下点选：切回 option 模式且保留既有选中（wa 语义）", () => {
    let d = initDrafts([Q({ multiSelect: true })])[0];
    d = patchPickOption(d, "A", true);
    d = patchPickOther(d);
    expect(d.other).toBe(true);
    d = patchPickOption(d, "B", true);
    expect(d.other).toBe(false);
    expect(d.selected).toEqual(["A", "B"]);
    expect(d.text).toBe(""); // other 模式未输入即切回，无文本可保留
  });
});

describe("buildReplyFromDraft", () => {
  test("未答完返回 null", () => {
    const d = initDrafts([Q()]);
    expect(buildReplyFromDraft([Q()], d)).toBeNull();
  });
  test("单题：答案文本直出（工具闸依赖精确字面量）", () => {
    const d = initDrafts([Q()]);
    d[0] = { ...d[0], selected: ["A"] };
    expect(buildReplyFromDraft([Q()], d)).toBe("A");
  });
  test("单题「其他」：自由文本 + 备注", () => {
    const d = initDrafts([Q()]);
    d[0] = { ...d[0], other: true, text: "自定义", notes: "补一句" };
    expect(buildReplyFromDraft([Q()], d)).toBe("自定义（备注：补一句）");
  });
  test("多题：Qn·问题：答案 多行拼接", () => {
    const qs = [Q(), Q({ question: "范围？" })];
    const d = initDrafts(qs);
    d[0] = { ...d[0], selected: ["A"] };
    d[1] = { ...d[1], other: true, text: "全部" };
    expect(buildReplyFromDraft(qs, d)).toBe("Q1·测试问题？：A\nQ2·范围？：全部");
  });
  test("allAnswered：全答完才 true", () => {
    const qs = [Q(), Q()];
    const d = initDrafts(qs);
    expect(allAnswered(qs, d)).toBe(false);
    d[0] = { ...d[0], selected: ["A"] };
    expect(allAnswered(qs, d)).toBe(false);
    d[1] = { ...d[1], selected: ["B"] };
    expect(allAnswered(qs, d)).toBe(true);
  });
});

describe("asQuestions 兼容归一", () => {
  test("旧单题形态包装", () => {
    const qs = asQuestions(undefined, "旧问题？", ["X", { label: "Y", description: "说明" }]);
    expect(qs).toHaveLength(1);
    expect(qs[0].options?.map((o) => o.label)).toEqual(["X", "Y"]);
  });
  test("旧 questions.prop 的 string options 归一为 {label}", () => {
    const qs = asQuestions(
      [{ question: "多选？", multiSelect: true, options: ["Web", "App"] } as any],
      "fallback", [],
    );
    expect(qs[0].options?.[0]).toEqual({ label: "Web" });
  });
});
