// dispatch-ui.test.ts — G-R1 对话路由前端纯逻辑（bun test 跑：无 DOM，不进 vitest 范围）
// 覆盖：answer 何时切视图线 / ask 候选与显示名回落 / to-ticket 弹窗文案要素
import { describe, expect, test } from "bun:test";
import { dispatchSwitchRole, dispatchCandidateList, dispatchToTicketText, dispatchAnswerNote } from "./dispatch-ui";

const ROLES = {
  assistant: { displayName: "通用助手", readOnly: true },
  explorer: { displayName: "探索者", readOnly: true },
  analyst: { displayName: "分析师", readOnly: true },
  developer: { displayName: "开发者", readOnly: false },
};
const label = (r: string) => (ROLES as any)[r]?.displayName ?? r;

describe("dispatchSwitchRole：只有 answer 且角色变化才切视图线", () => {
  test("answer 路由到别的角色 → 切线", () => {
    expect(dispatchSwitchRole({ action: "answer", role: "explorer" }, "assistant")).toBe("explorer");
  });
  test("answer 角色与会话当前一致 → 不切", () => {
    expect(dispatchSwitchRole({ action: "answer", role: "explorer" }, "explorer")).toBeNull();
  });
  test("to-ticket / ask 不切线（没跑角色回合）", () => {
    expect(dispatchSwitchRole({ action: "to-ticket", role: "developer" }, "assistant")).toBeNull();
    expect(dispatchSwitchRole({ action: "ask" }, "assistant")).toBeNull();
  });
});

describe("dispatchCandidateList：ask 单选候选", () => {
  test("优先后端给的 candidates，标签带显示名", () => {
    expect(dispatchCandidateList({ action: "ask", candidates: ["explorer", "analyst"] }, ROLES)).toEqual([
      { value: "explorer", label: "探索者（explorer）" },
      { value: "analyst", label: "分析师（analyst）" },
    ]);
  });
  test("后端没给候选 → 回落只读角色（可直答集合），不含写角色", () => {
    const list = dispatchCandidateList({ action: "ask" }, ROLES);
    expect(list.map((x) => x.value)).toEqual(["assistant", "explorer", "analyst"]);
    expect(list.some((x) => x.value === "developer")).toBe(false);
  });
  test("角色表里没有的名字也能显示（回落原名，不炸）", () => {
    expect(dispatchCandidateList({ action: "ask", candidates: ["ghost"] }, ROLES)).toEqual([{ value: "ghost", label: "ghost（ghost）" }]);
  });
});

describe("to-ticket / answer 文案", () => {
  test("to-ticket 弹窗含边界说明、分类理由、建议承接角色与建票后果", () => {
    const t = dispatchToTicketText({ action: "to-ticket", role: "developer", reason: "要改码提交" }, label);
    expect(t).toContain("对话不直接执行");
    expect(t).toContain("要改码提交");
    expect(t).toContain("建议承接：开发者");
    expect(t).toContain("初始上下文");
  });
  test("to-ticket 无建议角色时不写「建议承接」段", () => {
    expect(dispatchToTicketText({ action: "to-ticket" }, label)).not.toContain("建议承接");
  });
  test("answer 提示带角色显示名与理由（角色标注）", () => {
    expect(dispatchAnswerNote({ action: "answer", role: "explorer", reason: "查代码即可" }, label)).toBe("已路由至「探索者」：查代码即可");
  });
});
