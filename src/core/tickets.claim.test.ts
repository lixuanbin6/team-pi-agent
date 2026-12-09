// tickets.claim.test.ts — TEAM-DEPLOY A4：工单 owner 认领（claimTicket 落 state.json / ownerNoticeFor 软约束提示）。
// state.json 走 preload 临时 WF_ROOT，不碰生产数据（用随机工单号避让同进程其他测试）。
import { describe, expect, test, afterAll } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { loadState, saveState, claimTicket, ownerNoticeFor } from "./tickets";
import { STATE_FILE, WF_ROOT } from "./paths";

const ID = `CLAIM-TEST-${Date.now()}`;
const usageFile = join(WF_ROOT, `usage-claimtest.json`);

afterAll(() => {
  // 清理本用例写入的工单（state.json 是共享文件——只摘自己的键，不整文件删）
  try {
    const s = loadState();
    delete s.tickets[ID];
    saveState(s);
  } catch {}
  try { rmSync(usageFile); } catch {}
});

describe("claimTicket：认领/转让（A4）", () => {
  test("认领落 owner 字段；再认领=转让（owner 覆盖）；updatedAt 刷新", () => {
    saveState({ tickets: { [ID]: { id: ID, stage: "picked", updatedAt: new Date(Date.now() - 60_000).toISOString() } } });
    const t1 = claimTicket(ID, "lixb");
    expect(t1.owner).toBe("lixb");
    expect(Date.parse(t1.updatedAt)).toBeGreaterThan(Date.now() - 5000);
    const t2 = claimTicket(ID, "xiaowang"); // 转让：owner 直接覆盖（软约束，不校验角色）
    expect(t2.owner).toBe("xiaowang");
    expect(loadState().tickets[ID].owner).toBe("xiaowang");
  });
  test("空 owner/未知工单/无效 id 拒绝", () => {
    expect(() => claimTicket(ID, "  ")).toThrow(/owner 必填/);
    expect(() => claimTicket("GHOST-404", "lixb")).toThrow(/未知工单/);
    expect(() => claimTicket("", "lixb")).toThrow(/无效工单 id/);
    expect(() => claimTicket("undefined", "lixb")).toThrow(/无效工单 id/);
  });
});

describe("ownerNoticeFor：非 owner 推进提示（软约束——仅提示不硬禁）", () => {
  test("owner 缺失/本人/legacy 不提示；他人推进给提示（含 owner 与推进者名）", () => {
    expect(ownerNoticeFor({}, "lixb")).toBeNull();          // 无 owner → 不提示
    expect(ownerNoticeFor({ owner: "lixb" }, "lixb")).toBeNull(); // 本人推进 → 不提示
    expect(ownerNoticeFor({ owner: "lixb" }, "legacy")).toBeNull(); // 单人模式（无身份上下文）→ 不提示
    expect(ownerNoticeFor({ owner: "lixb" }, "")).toBeNull();
    const notice = ownerNoticeFor({ owner: "lixb" }, "xiaowang");
    expect(notice).toContain("lixb");
    expect(notice).toContain("xiaowang");
    expect(notice).toContain("软约束");
  });
});
