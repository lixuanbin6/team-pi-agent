// scheduler.test.ts — C1 一次性任务语义（纯函数）
// 背景：maybeRetro 给复盘任务写的是 cron "0 0 1 1 *"——全年只在 1 月 1 日 00:00 命中一次。
// 生产 state.json 里 SPRINT-V62 / v38 早已标记「已复盘」，schedule.json 里却根本没有 retro 任务。
import { describe, expect, test } from "bun:test";
import { isDue, cronMatches, validateCron, mergeSchedPatch, type SchedTask } from "./scheduler";

const at = (iso: string) => new Date(iso); // 周三 2026-12-09 10:07:00 本地时间

describe("isDue：本轮巡检该不该跑", () => {
  test("普通任务：enabled + cron 命中 → 跑", () => {
    expect(isDue({ enabled: true, cron: "* * * * *" }, at("2026-12-09T10:07:00"))).toBe(true);
    expect(isDue({ enabled: true, cron: "*/30 * * * *" }, at("2026-12-09T10:30:00"))).toBe(true);
  });
  test("普通任务：cron 不命中 → 不跑（哪怕只差一分钟）", () => {
    expect(isDue({ enabled: true, cron: "0 9 * * 1" }, at("2026-12-09T09:00:00"))).toBe(false); // 周三不是周一
    expect(isDue({ enabled: true, cron: "0 0 1 1 *" }, at("2026-12-09T00:00:00"))).toBe(false); // 旧复盘 cron：12 月不跑
  });
  test("disabled 任务：任何情况都不跑", () => {
    expect(isDue({ enabled: false, cron: "* * * * *" }, at("2026-12-09T10:07:00"))).toBe(false);
    expect(isDue({ enabled: false, once: true, cron: "* * * * *" }, at("2026-12-09T10:07:00"))).toBe(false);
  });
  test("once 任务：忽略 cron，下一轮巡检即跑", () => {
    expect(isDue({ enabled: true, once: true, cron: "* * * * *" }, at("2026-12-09T10:07:13"))).toBe(true);
    // cron 字段哪怕是那个「一年一次」的旧值，once 也不看它
    expect(isDue({ enabled: true, once: true, cron: "0 0 1 1 *" }, at("2026-12-09T10:07:13"))).toBe(true);
  });
  test("once 任务跑完后（enabled=false）不再触发——不会被无限重复执行", () => {
    expect(isDue({ enabled: false, once: true, cron: "* * * * *" }, at("2026-12-09T10:08:00"))).toBe(false);
  });
});

describe("mergeSchedPatch：POST /schedule patch 字段保全（once/history/lastRun 不丢）", () => {
  const prev: SchedTask = {
    name: "retro:V39", cron: "0 0 1 1 *", role: "pi", prompt: "复盘", enabled: true, once: true,
    title: "迭代复盘", assignee: "lixb",
    lastRun: { at: "2026-12-09T10:00:00", reply: "已复盘", ok: true },
    history: [{ at: "2026-12-09T10:00:00", ok: true, reply: "已复盘" }],
  };
  // 立项场景回归：行内编辑（只改负责人）打在 once 任务上——前端 patch() 总是带全已知字段（见 schedule.tsx）
  test("once 任务被 patch：once 仍为 true，history/lastRun 不丢", () => {
    const next = mergeSchedPatch(prev, { name: prev.name, cron: prev.cron, role: prev.role, prompt: prev.prompt, enabled: true, once: true, title: prev.title, assignee: "新负责人", planStart: undefined, planEnd: undefined, status: undefined });
    expect(next.once).toBe(true);                                  // 旧实现抹掉 once → 变常驻任务
    expect(next.history).toEqual(prev.history);                    // 旧实现只回填 lastRun，history 清零
    expect(next.lastRun).toEqual(prev.lastRun);
    expect(next.assignee).toBe("新负责人");
    expect(next.title).toBe("迭代复盘");
  });
  test("once 显式 false 可清（表单语义），缺省沿用 prev（旧前端不带 once 不再误清）", () => {
    expect(mergeSchedPatch(prev, { ...prev, once: false }).once).toBe(false);
    expect(mergeSchedPatch(prev, { ...prev }).once).toBe(true);
    expect(mergeSchedPatch(prev, { ...prev, once: undefined }).once).toBe(true);
  });
  test("新建任务（无 prev）：字段照存，服务端字段不产空壳", () => {
    const next = mergeSchedPatch(undefined, { name: "t1", cron: "*/30 * * * *", role: "ops", prompt: "p" });
    expect(next).toEqual({ name: "t1", cron: "*/30 * * * *", role: "ops", prompt: "p", enabled: true });
    expect("once" in next && next.once).toBeUndefined();
    expect(next.history).toBeUndefined(); expect(next.lastRun).toBeUndefined();
  });
  test("已知字段缺席即清空（行内编辑总是带全已知字段，语义与旧实现一致）；未知字段保全", () => {
    const weird = { ...prev, status: "进行中", planStart: "2026-12-01", futureField: { keep: true } } as SchedTask & { futureField?: object };
    const next = mergeSchedPatch(weird, { name: weird.name, cron: weird.cron, role: weird.role, prompt: weird.prompt } as any);
    expect(next.status).toBeUndefined();           // 提交未带 → 清（旧语义）
    expect(next.planStart).toBeUndefined();
    expect((next as any).futureField).toEqual({ keep: true });     // 未知字段铺底保全
    expect(next.enabled).toBe(true);               // 缺省 enabled=true（旧语义）
  });
});

// ---------- F2-1：cron 深度校验 + 区间/步进匹配 ----------

describe("validateCron：保存入口拦坏 cron（*/0→NaN、非数字、越界、区间语法）", () => {
  test("合法 cron 返回 null", () => {
    for (const ok of ["*/30 * * * *", "0 9 * * 1-5", "0 0 1 1 *", "5,35 2-4 * * *", "30 8 */2 * 0", "0 9 * * 7"])
      expect(validateCron(ok)).toBeNull();
  });
  test("字段数不对", () => {
    expect(validateCron("*/30 * * *")).toContain("5 字段");
    expect(validateCron("* * * * * *")).toContain("5 字段");
    expect(validateCron("")).toContain("5 字段");
  });
  test("*/0 → NaN 匹配永不触发，入口拒绝", () => {
    expect(validateCron("*/0 * * * *")).toContain("*/0");
    expect(validateCron("*/0 9 * * 1")).toContain("正整数");
  });
  test("非数字字段拒绝", () => {
    expect(validateCron("abc * * * *")).toContain("非数字");
    expect(validateCron("* 九点 * * *")).toContain("非数字");
    expect(validateCron("0 9- * * *")).toContain("数字"); // 区间缺右侧
  });
  test("越界值拒绝（分 0-59 / 时 0-23 / 日 1-31 / 月 1-12 / 周 0-7）", () => {
    expect(validateCron("60 * * * *")).toContain("范围");
    expect(validateCron("* 24 * * *")).toContain("范围");
    expect(validateCron("0 0 32 * *")).toContain("范围");
    expect(validateCron("0 0 * 13 *")).toContain("范围");
    expect(validateCron("0 0 * * 8")).toContain("范围");
  });
  test("区间语法合法但起点大于终点拒绝", () => {
    expect(validateCron("50-10 * * * *")).toContain("起点大于终点");
  });
});

describe("cronMatches：区间/步进支持（旧 matcher 区间永假、坏值静默不跑）", () => {
  const d = (iso: string) => new Date(iso);
  test("区间 1-5（周一到周五）", () => {
    expect(cronMatches("0 9 * * 1-5", d("2026-08-26T09:00:00"))).toBe(true); // 周三
    expect(cronMatches("0 9 * * 1-5", d("2026-08-29T09:00:00"))).toBe(false); // 周六
  });
  test("区间 + 步进 30-59/15", () => {
    expect(cronMatches("30-59/15 * * * *", d("2026-08-26T10:45:00"))).toBe(true);
    expect(cronMatches("30-59/15 * * * *", d("2026-08-26T10:40:00"))).toBe(false);
  });
  test("*/n 从域下界起算（日从 1、月从 1）", () => {
    expect(cronMatches("0 0 */2 * *", d("2026-08-01T00:00:00"))).toBe(true); // 1,3,5...
    expect(cronMatches("0 0 */2 * *", d("2026-08-02T00:00:00"))).toBe(false);
    expect(cronMatches("0 0 */3 * *", d("2026-09-01T00:00:00"))).toBe(true); // 1,4,7...
  });
  test("*/0 不匹配（旧实现 NaN===0 恒 false 的显式化）", () => {
    expect(cronMatches("*/0 * * * *", d("2026-08-26T10:30:00"))).toBe(false);
  });
  test("weekday 0/7 双表示（周日）", () => {
    expect(cronMatches("0 9 * * 7", d("2026-08-30T09:00:00"))).toBe(true); // 周日
    expect(cronMatches("0 9 * * 0", d("2026-08-30T09:00:00"))).toBe(true);
    expect(cronMatches("0 9 * * 7", d("2026-08-26T09:00:00"))).toBe(false); // 周三
  });
  test("逗号列表与区间混用", () => {
    expect(cronMatches("5,35 2-4 * * *", d("2026-08-26T03:35:00"))).toBe(true);
    expect(cronMatches("5,35 2-4 * * *", d("2026-08-26T05:35:00"))).toBe(false);
  });
});
