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
