// scheduler.test.ts — C1 一次性任务语义（纯函数）
// 背景：maybeRetro 给复盘任务写的是 cron "0 0 1 1 *"——全年只在 1 月 1 日 00:00 命中一次。
// 生产 state.json 里 SPRINT-V62 / v38 早已标记「已复盘」，schedule.json 里却根本没有 retro 任务。
import { describe, expect, test } from "bun:test";
import { isDue } from "./scheduler";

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
