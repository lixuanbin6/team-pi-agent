// cron-text.test.ts — 治理批次2（F2-1）：cron 人话翻译纯函数（UI 展示层，bun test 管辖）
import { describe, expect, test } from "bun:test";
import { cronToText } from "./cron-text";

describe("cronToText：常用形态人话翻译", () => {
  test("步进形态：*/N 分钟、每分钟、每小时、每小时第 N 分", () => {
    expect(cronToText("*/30 * * * *")).toBe("每 30 分钟");
    expect(cronToText("*/5 * * * *")).toBe("每 5 分钟");
    expect(cronToText("*/1 * * * *")).toBe("每分钟");
    expect(cronToText("* * * * *")).toBe("每分钟");
    expect(cronToText("0 * * * *")).toBe("每小时");
    expect(cronToText("30 * * * *")).toBe("每小时第 30 分");
    expect(cronToText("*/10 * * * 5")).toBe("每周五每 10 分钟");
  });

  test("固定时刻：每天/每周X/工作日/周末/周列表", () => {
    expect(cronToText("30 9 * * *")).toBe("每天 09:30");
    expect(cronToText("0 8 * * *")).toBe("每天 08:00");
    expect(cronToText("30 9 * * 5")).toBe("每周五 09:30");
    expect(cronToText("30 9 * * 0")).toBe("每周日 09:30");
    expect(cronToText("30 9 * * 7")).toBe("每周日 09:30"); // vixie：7=周日
    expect(cronToText("30 9 * * 1-5")).toBe("工作日（周一至周五） 09:30");
    expect(cronToText("0 10 * * 6,0")).toBe("周末（周六、周日） 10:00");
    expect(cronToText("0 10 * * 0,6")).toBe("周末（周六、周日） 10:00");
    expect(cronToText("30 9 * * 1,3,5")).toBe("每周一、周三、周五 09:30");
    expect(cronToText("0 9 * * 2-4")).toBe("每周二至周四 09:00");
  });

  test("小时/区间步进与月日年", () => {
    expect(cronToText("0 */2 * * *")).toBe("每 2 小时");
    expect(cronToText("30 */2 * * *")).toBe("每 2 小时（第 30 分）");
    expect(cronToText("*/5 9-18 * * *")).toBe("每天 09–18 点每 5 分钟");
    expect(cronToText("*/15 9-18 * * 1-5")).toBe("工作日（周一至周五） 09–18 点每 15 分钟");
    expect(cronToText("0 9 1 * *")).toBe("每月 1 日 09:00");
    expect(cronToText("30 9 1 3 *")).toBe("每年 3 月 1 日 09:30");
  });

  test("复杂/越界/歧义形态回原文（null）", () => {
    expect(cronToText("*/0 * * * *")).toBeNull(); // 步进 0（validateCron 也会拦）
    expect(cronToText("60 * * * *")).toBeNull(); // 分钟越界
    expect(cronToText("30 25 * * *")).toBeNull(); // 小时越界
    expect(cronToText("*/30 * * *")).toBeNull(); // 字段数不足
    expect(cronToText("1-5,9 * * * *")).toBeNull(); // 分钟列表（复杂形态）
    expect(cronToText("0 9 1,15 * *")).toBeNull(); // 日列表
    expect(cronToText("0 9 1 * 1")).toBeNull(); // 日+周同限（vixie OR 易误解）
    expect(cronToText("0 9 * * 8")).toBeNull(); // 周越界
    expect(cronToText("")).toBeNull();
    expect(cronToText("not a cron")).toBeNull();
  });
});
