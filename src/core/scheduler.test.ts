// scheduler.test.ts — C1 一次性任务语义（纯函数）
// 背景：maybeRetro 给复盘任务写的是 cron "0 0 1 1 *"——全年只在 1 月 1 日 00:00 命中一次。
// 生产 state.json 里 SPRINT-V62 / v38 早已标记「已复盘」，schedule.json 里却根本没有 retro 任务。
// F3（任务 2.1）：追加 nextCronRun（nextRunAt）/ missedCronRun + 补跑编排 / ExecutionRecord 落盘与读取。
import { describe, expect, test, afterAll } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDue, cronMatches, validateCron, mergeSchedPatch, nextCronRun, missedCronRun, planMissedReconcile, reconcileMissedTasks, appendExecRecord, readExecRecords, rotateExecHistory, SCHED_HIST_MAX_BYTES, type SchedTask } from "./scheduler";

const at = (iso: string) => new Date(iso); // 周三 2026-12-09 10:07:00 本地时间
const isoOf = (iso: string) => new Date(iso).toISOString(); // 断言用：与本地时区解耦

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
  test("notifyTargets：数组覆盖 / 缺省沿用 prev（保护 curl 建的存量任务）", () => {
    const prev: SchedTask = { name: "t", cron: "0 9 * * 1-5", role: "ops", prompt: "p", enabled: true, notifyTargets: ["a"] };
    expect(mergeSchedPatch(prev, { name: "t", cron: prev.cron, role: prev.role, prompt: "p", enabled: true, notifyTargets: ["b", "c"] }).notifyTargets).toEqual(["b", "c"]);
    expect(mergeSchedPatch(prev, { name: "t", cron: prev.cron, role: prev.role, prompt: "p", enabled: true }).notifyTargets).toEqual(["a"]);
    expect(mergeSchedPatch(undefined, { name: "t", cron: prev.cron, role: prev.role, prompt: "p", enabled: true }).notifyTargets).toBeUndefined();
  });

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

// ---------- F3（任务 2.1）：nextRunAt / 错过补跑 / ExecutionRecord ----------

describe("nextCronRun：下次触发时间（严格晚于基准，非法 cron → null）", () => {
  test("分钟步进 */30：10:07 → 10:30；整点命中后严格后推 → 11:00", () => {
    expect(nextCronRun("*/30 * * * *", at("2026-12-09T10:07:00"))!.getTime()).toBe(at("2026-12-09T10:30:00").getTime());
    expect(nextCronRun("*/30 * * * *", at("2026-12-09T10:30:00"))!.getTime()).toBe(at("2026-12-09T11:00:00").getTime());
  });
  test("每分钟：带秒的基准秒归零后严格后推（10:07:30 → 10:08:00）", () => {
    expect(nextCronRun("* * * * *", at("2026-12-09T10:07:30"))!.getTime()).toBe(at("2026-12-09T10:08:00").getTime());
  });
  test("固定工作日：周三之后 → 下周一 09:00（跨多日日级跳跃）", () => {
    expect(nextCronRun("0 9 * * 1", at("2026-12-09T10:00:00"))!.getTime()).toBe(at("2026-12-14T09:00:00").getTime());
  });
  test("weekday 7（周日双表示）：周三之后 → 周日 09:00", () => {
    expect(nextCronRun("0 9 * * 7", at("2026-12-09T10:00:00"))!.getTime()).toBe(at("2026-12-13T09:00:00").getTime());
  });
  test("年度 cron 0 0 1 1 *：12 月 → 次年 1/1 00:00（月级跳跃覆盖闰年跨度）", () => {
    expect(nextCronRun("0 0 1 1 *", at("2026-12-09T10:00:00"))!.getTime()).toBe(at("2027-01-01T00:00:00").getTime());
    expect(nextCronRun("0 0 1 2 *", at("2026-03-05T10:00:00"))!.getTime()).toBe(at("2027-02-01T00:00:00").getTime()); // 2 月且跨年
  });
  test("小时步进 30 */2：09:40 → 10:30（时不命中跳下个偶数整点）", () => {
    expect(nextCronRun("30 */2 * * *", at("2026-12-09T09:40:00"))!.getTime()).toBe(at("2026-12-09T10:30:00").getTime());
  });
  test("逗号 + 区间：5,35 2-4 从 03:35 → 04:05（严格后推）", () => {
    expect(nextCronRun("5,35 2-4 * * *", at("2026-12-09T03:35:00"))!.getTime()).toBe(at("2026-12-09T04:05:00").getTime());
  });
  test("日域单数字：0 9 31 * * 从 12/09 → 12/31 09:00（日内逐天试）", () => {
    expect(nextCronRun("0 9 31 * *", at("2026-12-09T10:00:00"))!.getTime()).toBe(at("2026-12-31T09:00:00").getTime());
  });
  test("非法 cron → null（*/0、非数字、字段数不够）", () => {
    expect(nextCronRun("*/0 * * * *", at("2026-12-09T10:00:00"))).toBeNull();
    expect(nextCronRun("abc * * * *", at("2026-12-09T10:00:00"))).toBeNull();
    expect(nextCronRun("0 9 * *", at("2026-12-09T10:00:00"))).toBeNull();
  });
});

describe("missedCronRun：错过判定（假 now；存在 上次运行 < t ≤ now 的触发点才算错过）", () => {
  const cron = "0 9 * * 1"; // 每周一 09:00
  test("上次运行周一 08:55，now 周一 10:00 → 错过周一 09:00", () => {
    expect(missedCronRun(cron, "2026-12-14T08:55:00", at("2026-12-14T10:00:00"))!.getTime()).toBe(at("2026-12-14T09:00:00").getTime());
  });
  test("上次运行就是 09:00 那次（09:30 完成），now 同一窗口 → 未错过（下次在下周一）", () => {
    expect(missedCronRun(cron, "2026-12-14T09:30:00", at("2026-12-14T10:00:00"))).toBeNull();
  });
  test("上次运行上周一 09:05，now 本周一 10:00 → 错过本周一 09:00", () => {
    expect(missedCronRun(cron, "2026-12-07T09:05:00", at("2026-12-14T10:00:00"))!.getTime()).toBe(at("2026-12-14T09:00:00").getTime());
  });
  test("从未运行：24h 回看窗内有触发点 → 错过；窗外 → null（防老任务风暴）", () => {
    expect(missedCronRun(cron, undefined, at("2026-12-14T10:00:00"))!.getTime()).toBe(at("2026-12-14T09:00:00").getTime()); // 周一 10:00，回看窗含 09:00
    expect(missedCronRun(cron, undefined, at("2026-12-15T10:00:00"))).toBeNull(); // 周二 10:00，窗内无周一 09:00
  });
  test("lastRunAt 在未来（时钟偏斜）/坏时间戳 → 按 24h 回看，不误判", () => {
    expect(missedCronRun(cron, "2026-12-14T11:00:00", at("2026-12-14T10:00:00"))).toBeNull();
    expect(missedCronRun(cron, "not-a-date", at("2026-12-14T10:00:00"))!.getTime()).toBe(at("2026-12-14T09:00:00").getTime());
  });
});

describe("planMissedReconcile + reconcileMissedTasks：补跑编排（假 now + 注入 run）", () => {
  const base: SchedTask = { name: "a", cron: "0 9 * * 1", role: "r", prompt: "p", enabled: true };
  const ran = (n: string): SchedTask => ({ ...base, name: n, lastRun: { at: "2026-12-14T08:55:00", reply: "", ok: true } });
  test("计划：错过/once 未运行进计划；未错过/禁用/once 已运行/非法 cron 不进", () => {
    const plan = planMissedReconcile({
      missed: ran("missed"), notMissed: { ...base, name: "notMissed", lastRun: { at: "2026-12-14T09:30:00", reply: "", ok: true } },
      disabled: { ...ran("disabled"), enabled: false }, onceFresh: { ...base, name: "onceFresh", once: true },
      onceDone: { ...base, name: "onceDone", once: true, lastRun: { at: "2026-12-13T09:00:00", reply: "", ok: true } },
      badCron: { ...ran("badCron"), cron: "*/0 * * * *" },
    }, at("2026-12-14T10:00:00"));
    expect(plan).toEqual([{ name: "missed", plannedAt: isoOf("2026-12-14T09:00:00") }, { name: "onceFresh" }]);
  });
  test("编排：顺序补跑、cron 带 catchUp/plannedAt、once 不带标记、失败继续、返回成功清单", async () => {
    const calls: [string, { catchUp?: boolean; plannedAt?: string } | undefined][] = [];
    const run = async (name: string, o?: { catchUp?: boolean; plannedAt?: string }) => { calls.push([name, o]); if (name === "boom") throw new Error("boom"); };
    const tasks = { boom: ran("boom"), fine: ran("fine"), onceFresh: { ...base, name: "onceFresh", once: true } };
    const { ran: done, skipped } = await reconcileMissedTasks({ run, now: at("2026-12-14T10:00:00"), tasks });
    expect(calls.map((c) => c[0])).toEqual(["boom", "fine", "onceFresh"]); // 顺序执行；boom 失败不阻断
    expect(calls[0][1]).toMatchObject({ catchUp: true, plannedAt: isoOf("2026-12-14T09:00:00") });
    expect(calls[1][1]).toMatchObject({ catchUp: true });
    expect(calls[2][1]?.catchUp).toBeFalsy(); // once 任务的尽快跑不是「补跑」，不带标记
    expect(done).toEqual(["fine", "onceFresh"]);
    expect(skipped).toEqual([]);
  });
  test("回归（审查修复）：计划生成后 tick 抢跑同一触发点 → 执行前复核 lastRun，不重复补跑", async () => {
    const tasks: Record<string, SchedTask> = { a: ran("a"), b: ran("b"), onceC: { ...base, name: "onceC", once: true } }; // a/b 错过周一 09:00，onceC 从未运行
    const calls: string[] = [];
    const res = await reconcileMissedTasks({
      run: async (name) => {
        calls.push(name);
        if (name === "a") {
          // 跑 a 期间，60s tick 把 b 按同一触发点跑完（taskRunning 已释放，不会走 skipped 短路）、onceC 也已运行
          tasks.b = { ...tasks.b, lastRun: { at: "2026-12-14T09:02:00", reply: "", ok: true } };
          tasks.onceC = { ...tasks.onceC, lastRun: { at: "2026-12-14T09:30:00", reply: "", ok: true } };
        }
      },
      now: at("2026-12-14T10:00:00"), tasks,
    });
    expect(calls).toEqual(["a"]);           // b/onceC 不再执行——同一触发点不跑两次
    expect(res.ran).toEqual(["a"]);
    expect(res.skipped).toEqual(["b", "onceC"]); // 跳过可见；run 未被调用即不写「补跑」history
  });
});

describe("appendExecRecord / readExecRecords：schedule-history.jsonl 追加与读取", () => {
  const dir = mkdtempSync(join(tmpdir(), "sched-exec-"));
  const file = join(dir, "history.jsonl");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const rec = (startedAt: string, ok: boolean): Parameters<typeof appendExecRecord>[0] =>
    ({ task: "t1", plannedAt: "2026-12-14T09:00:00.000Z", startedAt, endedAt: startedAt, ok });
  test("追加两条 → 两行（换行在错误摘要内被转义，单行原子）；读取新→旧", () => {
    appendExecRecord(rec("2026-12-14T09:00:01.000Z", true), file);
    appendExecRecord({ task: "t1", plannedAt: "2026-12-21T09:00:00.000Z", startedAt: "2026-12-21T09:00:01.000Z", endedAt: "2026-12-21T09:00:05.000Z", ok: false, error: "执行失败：boom\n第二行", catchUp: true }, file);
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2); // 一记录一行
    const recs = readExecRecords(10, file);
    expect(recs).toHaveLength(2);
    expect(recs[0].startedAt).toBe("2026-12-21T09:00:01.000Z"); // 最新在前
    expect(recs[1].ok).toBe(true);
    expect(recs[0].catchUp).toBe(true);
    expect(recs[0].error).toContain("\n"); // 换行被 JSON 转义，仍在单行内
  });
  test("limit 取最近 N 条；坏行跳过；文件不存在 → []", () => {
    expect(readExecRecords(1, file)).toHaveLength(1);
    writeFileSync(file, `${readFileSync(file, "utf8")}{broken\n`);
    expect(readExecRecords(10, file)).toHaveLength(2);
    expect(readExecRecords(10, join(dir, "nope.jsonl"))).toEqual([]);
  });
  test("缺省 file 参数 = SCHED_HIST_FILE（隔离 WF_ROOT 下读写，防默认路径断裂回归）", () => {
    appendExecRecord(rec("2026-12-14T09:00:01.000Z", true));
    const recs = readExecRecords(5);
    expect(recs).toHaveLength(1);
    expect(recs[0].ok).toBe(true);
  });
});

describe("执行历史轮转与尾读（BATCH-EXEC 任务 3.6）：超限保留最新一半，读侧不全量加载，接口不变", () => {
  const dir = mkdtempSync(join(tmpdir(), "sched-rot-"));
  const file = join(dir, "history.jsonl");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const line = (i: number) => JSON.stringify({ task: `t${String(i).padStart(4, "0")}`, plannedAt: "2026-12-14T09:00:00.000Z", startedAt: "2026-12-14T09:00:01.000Z", endedAt: "2026-12-14T09:00:02.000Z", ok: true });
  const taskOf = (r: { task?: string }) => Number((r.task ?? "").slice(1));

  test("rotateExecHistory：6 行超限 → 主文件留最新 3 行，.old 拿老 3 行，无 .tmp 残留", () => {
    writeFileSync(file, `${[0, 1, 2, 3, 4, 5].map(line).join("\n")}\n`);
    expect(rotateExecHistory(file, 16)).toBe(true); // 每行 >8 字节，6 行总量远超 16B 阈值
    const main = readFileSync(file, "utf8").trim().split("\n");
    expect(main).toHaveLength(3);
    expect(JSON.parse(main[0]).task).toBe("t0003"); // 最新一半：t3–t5
    expect(JSON.parse(main[2]).task).toBe("t0005");
    const old = readFileSync(`${file}.old`, "utf8").trim().split("\n");
    expect(old).toHaveLength(3);
    expect(JSON.parse(old[0]).task).toBe("t0000"); // 老一半：t0–t2，序保持老→新
    expect(JSON.parse(old[2]).task).toBe("t0002");
    expect(existsSync(`${file}.tmp`)).toBe(false);
    expect(existsSync(`${file}.old.tmp`)).toBe(false);
  });

  test("读侧跨 .old 合并：readExecRecords 能读到轮转前的老记录，新→旧总序不变", () => {
    const recs = readExecRecords(10, file); // 主文件只有 3 条 < 10 → 自动补读 .old 的 3 条
    expect(recs).toHaveLength(6);
    expect(recs.map(taskOf)).toEqual([5, 4, 3, 2, 1, 0]); // 全量新→旧
    expect(readExecRecords(4, file).map(taskOf)).toEqual([5, 4, 3, 2]); // 够数就不读 .old
  });

  test("尾读不全量加载：5000 行大文件只读尾部——readExecRecords(limit) 返回恰为最新 limit 条", () => {
    const big = join(dir, "big.jsonl");
    const rows: string[] = [];
    for (let i = 0; i < 5000; i++) rows.push(line(i));
    writeFileSync(big, `${rows.join("\n")}\n`);
    const last5 = readExecRecords(5, big);
    expect(last5.map(taskOf)).toEqual([4999, 4998, 4997, 4996, 4995]);
    const last500 = readExecRecords(500, big); // 500 行 ≈ 75KB > 64KB 块：必须跨块倒读才能取齐
    expect(last500).toHaveLength(500);
    expect(last500[0].task).toBe("t4999");
    expect(last500[499].task).toBe("t4500");
    expect(readExecRecords(1, big)[0].task).toBe("t4999");
  });

  test("跨块边界多字节字符不撕裂：3 字节「契」跨 64KB 边界，读出无 U+FFFD 且与写入一致（审查修复回归）", () => {
    const bnd = join(dir, "utf8-boundary.jsonl");
    // 构造：首行前缀 26B + a×P，使「契」的首字节落在绝对 offset 65535（字节 65535/65536/65537 分属两个 64KB 块）
    const prefix = `{"task":"t0000","error":"`;
    const P = 64 * 1024 - 1 - Buffer.byteLength(prefix);
    const head = Buffer.from(`${prefix}${"a".repeat(P)}契约外端点调用","ok":true}\n`, "utf8");
    expect(head.subarray(64 * 1024 - 1, 64 * 1024 + 2).toString("hex")).toBe(Buffer.from("契", "utf8").toString("hex")); // 确实跨块
    const rest: string[] = [];
    for (let i = 1; i <= 600; i++) rest.push(`${JSON.stringify({ task: `u${String(i).padStart(4, "0")}`, error: `e${i}`, startedAt: "2026-12-14T09:00:01.000Z", endedAt: "2026-12-14T09:00:02.000Z", ok: true })}\n`);
    writeFileSync(bnd, Buffer.concat([head, Buffer.from(rest.join(""), "utf8")]));
    const recs = readExecRecords(700, bnd); // 全量读：尾部倒读必须跨 64KB 块边界
    expect(recs).toHaveLength(601);
    expect(recs.some((r) => (r.error ?? "").includes("\uFFFD"))).toBe(false); // 无 U+FFFD（旧实现此处撕成“\uFFFD约外”）
    expect(recs[recs.length - 1].error).toBe(`${"a".repeat(P)}契约外端点调用`); // 跨界首行与写入逐字节一致
    expect(recs.slice(0, 600).map((r) => r.error)).toEqual(Array.from({ length: 600 }, (_, k) => `e${600 - k}`)); // 其余记录无损
  });

  test("appendExecRecord 默认 1MB 阈值自轮转：追加触发切割，刚追加的记录可读、序正确", () => {
    const fat = join(dir, "fat.jsonl");
    const pad = "x".repeat(400);
    const fatLine = (i: number) => JSON.stringify({ task: `f${String(i).padStart(6, "0")}`, error: pad, startedAt: "2026-12-14T09:00:01.000Z", endedAt: "2026-12-14T09:00:02.000Z", ok: true });
    // 直接写到刚好超过 1MB：3400 行 × ~530B ≈ 1.8MB
    const many: string[] = [];
    for (let i = 0; i < 3400; i++) many.push(fatLine(i));
    writeFileSync(fat, `${many.join("\n")}\n`);
    expect(readFileSync(fat).length).toBeGreaterThan(SCHED_HIST_MAX_BYTES);
    appendExecRecord({ task: "fNEW", plannedAt: "2026-12-14T09:00:00.000Z", startedAt: "2026-12-14T09:00:01.000Z", endedAt: "2026-12-14T09:00:02.000Z", ok: true }, fat);
    expect(existsSync(`${fat}.old`)).toBe(true); // 追加触发了轮转
    expect(readFileSync(fat).length).toBeLessThan(SCHED_HIST_MAX_BYTES); // 主文件回到阈下
    const recs = readExecRecords(3, fat);
    expect(recs[0].task).toBe("fNEW"); // 刚追加的最新记录
    expect(readExecRecords(5000, fat)).toHaveLength(3401); // 主 + .old 全量可读，无丢失
  });

  test("向后兼容：未超限文件不轮转；坏行/缺文件/缺 .old 均不炸（旧文件照读）", () => {
    const small = join(dir, "small.jsonl");
    writeFileSync(small, `${[0, 1].map(line).join("\n")}\n`);
    expect(rotateExecHistory(small, SCHED_HIST_MAX_BYTES)).toBe(false); // 阈下不轮转、不建 .old
    expect(existsSync(`${small}.old`)).toBe(false);
    expect(readExecRecords(10, small).map(taskOf)).toEqual([1, 0]); // 旧行为不变
    writeFileSync(small, `${readFileSync(small, "utf8")}{broken\n`); // 坏行：读侧跳过（旧口径）
    expect(readExecRecords(10, small)).toHaveLength(2);
    expect(readExecRecords(10, join(dir, "nope.jsonl"))).toEqual([]); // 缺文件
    const rotSmall = join(dir, "rot-small.jsonl");
    writeFileSync(rotSmall, `${line(9)}\n`);
    expect(readExecRecords(5, rotSmall)).toHaveLength(1); // 无 .old 也不炸
  });
});
