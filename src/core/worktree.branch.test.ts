// worktree.branch.test.ts — TEAM-DEPLOY A2：分支命名身份渗透（_{operator} 后缀；legacy 缺省=历史行为原样）。
// 纯函数 branchNameFor 单测，不碰 git。
import { describe, expect, test } from "bun:test";
import { branchNameFor, operatorSlug, riskSlug } from "./worktree";

describe("branchNameFor：A2 身份渗透", () => {
  test("sprint 票：legacy 保持 _lixb（存量分支/远端零迁移）；operator 换成 _{operator}", () => {
    const t = { sprint: "v2.3", id: "HLKCRM-3809" };
    expect(branchNameFor(t, "legacy", "HLKCRM-3809")).toBe("feature/v2.3_HLKCRM-3809_lixb");
    expect(branchNameFor(t, "lixb", "HLKCRM-3809")).toBe("feature/v2.3_HLKCRM-3809_lixb"); // 同名无感
    expect(branchNameFor(t, "xiaowang", "HLKCRM-3809")).toBe("feature/v2.3_HLKCRM-3809_xiaowang");
    expect(branchNameFor(t, null, "HLKCRM-3809")).toBe("feature/v2.3_HLKCRM-3809_lixb"); // 缺省=legacy 兼容
  });
  test("无 sprint 票：legacy 无后缀（wip 历史行为）；operator 带后缀", () => {
    expect(branchNameFor({}, "legacy", "T-1")).toBe("feature/wip_T-1");
    expect(branchNameFor({}, "xiaowang", "T-1")).toBe("feature/wip_T-1_xiaowang");
  });
  test("风险票 hotfix：legacy 保持 _lixb；operator 换后缀（要点仍取 alias 英文片段）", () => {
    const t = { kind: "risk", alias: "登录页 500 error fix" };
    expect(branchNameFor(t, "legacy", "R-1")).toBe(`hotfix/${riskSlug(t)}_lixb`);
    expect(branchNameFor(t, "xiaowang", "R-1")).toBe(`hotfix/${riskSlug(t)}_xiaowang`);
  });
  test("operatorSlug：大写折叠/非法字符折叠 _/越界截断；空回落 legacy", () => {
    expect(operatorSlug("Xiao.Wang")).toBe("xiao_wang");
    expect(operatorSlug("a/b@c")).toBe("a_b_c");
    expect(operatorSlug("")).toBe("");
    expect(operatorSlug(null)).toBe("");
    expect(branchNameFor({ sprint: "s" }, undefined, "T-2")).toBe("feature/s_T-2_lixb");
    expect(branchNameFor({ sprint: "s" }, "   ", "T-2")).toBe("feature/s_T-2_lixb");
  });
});
