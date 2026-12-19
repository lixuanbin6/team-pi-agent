import { describe, test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maskWebhook, readNotifyConfig, resolveWecomWebhook } from "./notify";

const tmpAgentDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "notify-test-"));
  mkdirSync(dir, { recursive: true });
  return dir;
};

describe("resolveWecomWebhook（settings 优先 / env 兜底 / 总开关短路）", () => {
  test("无 settings 无 env → undefined", () => {
    expect(resolveWecomWebhook(tmpAgentDir(), undefined)).toBeUndefined();
  });

  test("无 settings，env 有值 → env 兜底", () => {
    expect(resolveWecomWebhook(tmpAgentDir(), "https://qyapi.example.com/hook")).toBe("https://qyapi.example.com/hook");
  });

  test("settings 有值 → 覆盖 env", () => {
    const dir = tmpAgentDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ wecomWebhook: "https://qyapi.example.com/ui" }));
    expect(resolveWecomWebhook(dir, "https://qyapi.example.com/env")).toBe("https://qyapi.example.com/ui");
  });

  test("总开关 wecomPushEnabled=false → 短路返回 undefined（env 有值也不推）", () => {
    const dir = tmpAgentDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ wecomPushEnabled: false, wecomWebhook: "https://qyapi.example.com/ui" }));
    expect(resolveWecomWebhook(dir, "https://qyapi.example.com/env")).toBeUndefined();
  });

  test("settings.json 损坏 → 不抛错，回落 env", () => {
    const dir = tmpAgentDir();
    writeFileSync(join(dir, "settings.json"), "{ broken json");
    expect(resolveWecomWebhook(dir, "https://qyapi.example.com/env")).toBe("https://qyapi.example.com/env");
  });

  test("readNotifyConfig 忽略非字符串/非布尔脏值", () => {
    const dir = tmpAgentDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ wecomWebhook: 123, wecomPushEnabled: "yes" }));
    expect(readNotifyConfig(dir)).toEqual({});
  });
});

describe("maskWebhook（key 只露尾 4 位）", () => {
  test("标准企微 webhook", () => {
    const m = maskWebhook("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=d9dcedf4-0f1b-41ca-8396-3784e62dffc4");
    expect(m).toContain("****");
    expect(m).not.toContain("d9dcedf4-0f1b");
    expect(m.endsWith("ffc4")).toBe(true);
  });

  test("非 webhook 形态长串打码", () => {
    expect(maskWebhook("https://example.com/very/long/path/secret-value-1234567890")).toContain("****");
  });
});

// ---- pushDestinationsForTask（任务级目的地解析）----
import { pushDestinationsForTask, loadNotifyTargets, saveNotifyTargets, type NotifyTarget } from "./notify";

const mkTargets = (dir: string, targets: NotifyTarget[]) => saveNotifyTargets(dir, targets);

describe("pushDestinationsForTask（总开关/任务多选/全局兑底）", () => {
  const wf = tmpAgentDir();
  const hook = "https://qyapi.weixin.qq.com/hook";

  test("总开关关 → 无论任务怎么选都 []", () => {
    const dir = tmpAgentDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ wecomPushEnabled: false }));
    mkTargets(wf, [{ id: "a", name: "群A", type: "wecom-webhook", webhook: hook, enabled: true }]);
    expect(pushDestinationsForTask(dir, wf, hook, ["a"])).toEqual([]);
  });

  test("任务选了目标 → 只推启用的匹配项；已删/停用的跳过", () => {
    const dir = tmpAgentDir();
    mkTargets(wf, [
      { id: "a", name: "群A", type: "wecom-webhook", webhook: "https://x/a", enabled: true },
      { id: "b", name: "群B", type: "wecom-webhook", webhook: "https://x/b", enabled: false },
    ]);
    expect(pushDestinationsForTask(dir, wf, hook, ["a", "b", "ghost"])).toEqual([{ id: "a", name: "群A", webhook: "https://x/a" }]);
    expect(loadNotifyTargets(wf).length).toBe(2);
  });

  test("任务未选 → 全局兑底（settings webhook 优先于 env）", () => {
    const dir = tmpAgentDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ wecomWebhook: "https://x/global" }));
    expect(pushDestinationsForTask(dir, wf, hook, undefined)).toEqual([{ id: "global", name: "全局兑底", webhook: "https://x/global" }]);
    expect(pushDestinationsForTask(dir, wf, hook, [])).toEqual([{ id: "global", name: "全局兑底", webhook: "https://x/global" }]);
  });

  test("无 settings 无 env 无任务目标 → []", () => {
    expect(pushDestinationsForTask(tmpAgentDir(), wf, undefined, undefined)).toEqual([]);
  });

  test("原子写：saveNotifyTargets 落盘可回读", () => {
    mkTargets(wf, [{ id: "z", name: "群Z", type: "wecom-webhook", webhook: "https://x/z", enabled: true }]);
    expect(loadNotifyTargets(wf).map((t) => t.id)).toContain("z");
  });
});

describe("pushDestinationsForTask：显式目标全部失效 → 回退全局兑底（P0 语义修正）", () => {
  const wf = tmpAgentDir();
  test("选中的目标全被删/停用 → 回退 env 兑底，不静默蒸发", () => {
    const dir = tmpAgentDir();
    mkTargets(wf, [{ id: "a", name: "群A", type: "wecom-webhook", webhook: "https://x/a", enabled: false }]);
    expect(pushDestinationsForTask(dir, wf, "https://qyapi.example.com/env", ["a"])).toEqual([{ id: "global", name: "全局兑底", webhook: "https://qyapi.example.com/env" }]);
  });

  test("部分命中 → 只推命中的，不叠加全局", () => {
    const dir = tmpAgentDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ wecomWebhook: "https://x/global" }));
    mkTargets(wf, [
      { id: "a", name: "群A", type: "wecom-webhook", webhook: "https://x/a", enabled: true },
      { id: "b", name: "群B", type: "wecom-webhook", webhook: "https://x/b", enabled: false },
    ]);
    expect(pushDestinationsForTask(dir, wf, "https://x/env", ["a", "b", "ghost"])).toEqual([{ id: "a", name: "群A", webhook: "https://x/a" }]);
  });
});
