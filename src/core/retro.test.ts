// retro.test.ts — 迭代复盘登记（自 core/agent.ts 拆出的 retro.ts 针对性单测）
// 目录隔离：PI_WORKFLOWS_ROOT 由 preload 指到临时目录（schedule.json / state.json 落临时区）。
// unattended 集成测试覆盖 once 任务真跑链路；这里覆盖判定/防重/先建任务再标记的语义。
import { describe, expect, test } from "bun:test";
import { maybeRetro } from "./retro";
import { loadSched } from "./scheduler";

const ticket = (id: string, sprint: string, stage: string) => ({ id, sprint, stage, updatedAt: "" }) as any;

describe("maybeRetro", () => {
  test("同 sprint 全部 deployed → 登记一次性复盘任务并标记 retros（先建任务再标记）", () => {
    const s: any = { tickets: { "HLKCRM-1": ticket("HLKCRM-1", "SPRINT-T1", "deployed"), "HLKCRM-2": ticket("HLKCRM-2", "SPRINT-T1", "deployed") } };
    expect(maybeRetro(s)).toBe("SPRINT-T1");
    const tasks = loadSched();
    const name = "retro:SPRINT-T1";
    expect(tasks[name]).toBeDefined();
    expect(tasks[name].once).toBe(true);      // 一次性：下一轮巡检即跑
    expect(tasks[name].role).toBe("analyst");
    expect(s.retros["SPRINT-T1"]).toBeTruthy(); // 已标记
  });
  test("已标记 → 不重复登记（state.retros 防重）", () => {
    const s: any = { tickets: { "HLKCRM-1": ticket("HLKCRM-1", "SPRINT-T2", "deployed") }, retros: { "SPRINT-T2": new Date().toISOString() } };
    expect(maybeRetro(s)).toBeNull();
    expect(loadSched()["retro:SPRINT-T2"]).toBeUndefined();
  });
  test("未全部 deployed → null 不登记", () => {
    const s: any = { tickets: { "HLKCRM-1": ticket("HLKCRM-1", "SPRINT-T3", "deployed"), "HLKCRM-2": ticket("HLKCRM-2", "SPRINT-T3", "developing") } };
    expect(maybeRetro(s)).toBeNull();
  });
  test("sched:/__global__/wecom: 会话不进 sprint 统计；archived 工单跳过", () => {
    const s: any = { tickets: {
      "sched:retro-x": ticket("sched:retro-x", "SPRINT-T4", "deployed"),
      "__global__": ticket("__global__", "SPRINT-T4", "deployed"),
      "wecom:a1": ticket("wecom:a1", "SPRINT-T4", "deployed"),
      "HLKCRM-9": { ...ticket("HLKCRM-9", "SPRINT-T4", "deployed"), archived: true },
    } };
    expect(maybeRetro(s)).toBeNull(); // 全被过滤 → 无 sprint 统计
  });
});
