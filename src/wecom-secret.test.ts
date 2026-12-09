// wecom-secret.test.ts — CU-1 H8：secret 脱敏回显 / save 合并语义 / env 化解析（纯函数）
import { describe, expect, test, afterEach } from "bun:test";
import { envVarNameFor, isMaskedSecret, maskChannelForClient, maskSecret, mergeChannelSecret, resolveChannelSecret } from "./wecom-secret";

afterEach(() => { delete process.env.WE_COM_TEST_SECRET; });

describe("maskSecret / isMaskedSecret：脱敏形态", () => {
  test("只留尾 4 位；空值归空串", () => {
    expect(maskSecret("supersecret12345")).toBe("***2345");
    expect(maskSecret("ab")).toBe("***ab"); // 短值也只回尾部（不泄露长度以外的信息即可）
    expect(maskSecret("")).toBe("");
    expect(maskSecret(undefined)).toBe("");
  });
  test("masked 判定：*** 开头视为回显", () => {
    expect(isMaskedSecret("***abcd")).toBe(true);
    expect(isMaskedSecret("abcd")).toBe(false);
    expect(isMaskedSecret("")).toBe(false);
    expect(isMaskedSecret(undefined)).toBe(false);
  });
});

describe("maskChannelForClient：GET 响应不含明文", () => {
  test("明文配置 → ***尾4 + masked:true", () => {
    const out = maskChannelForClient({ name: "日志机器人", botId: "b1", secret: "supersecret12345", role: "logbot" });
    expect(out.secret).toBe("***2345");
    expect(out.masked).toBe(true);
    expect(JSON.stringify(out)).not.toContain("supersecret12345");
  });
  test("secretEnv 配置 → secret 置空 + secretReady 标记", () => {
    process.env.WE_COM_TEST_SECRET = "envval";
    const out = maskChannelForClient({ name: "x", botId: "b2", secret: "", secretEnv: "WE_COM_TEST_SECRET", role: "r" });
    expect(out.secret).toBe("");
    expect(out.secretEnv).toBe("WE_COM_TEST_SECRET");
    expect(out.secretReady).toBe(true);
    expect(out.masked).toBe(true);
  });
  test("secretEnv 未配置 → secretReady:false（如实暴露缺凭据）", () => {
    const out = maskChannelForClient({ name: "x", botId: "b2", secretEnv: "WE_COM_TEST_SECRET", role: "r" });
    expect(out.secretReady).toBe(false);
  });
});

describe("mergeChannelSecret：save 合并语义（H8-b）", () => {
  const existing = { secret: "supersecret12345" };
  test("masked 回显不覆盖真实值", () => {
    const r = mergeChannelSecret({ secret: "***2345" }, existing);
    expect(r).toEqual({ ok: true, fields: { secret: "supersecret12345" } });
  });
  test("空 secret 继承盘上原值（名字/角色/开关可改，secret 不动）", () => {
    const r = mergeChannelSecret({ secret: "" }, existing);
    expect(r).toEqual({ ok: true, fields: { secret: "supersecret12345" } });
  });
  test("显式新明文覆盖并清除 secretEnv", () => {
    const r = mergeChannelSecret({ secret: "brand-new", secretEnv: "WE_COM_TEST_SECRET" }, { secretEnv: "WE_COM_TEST_SECRET" });
    expect(r).toEqual({ ok: true, fields: { secret: "brand-new" } });
  });
  test("显式 secretEnv → env 通道（secret 不落盘）", () => {
    const r = mergeChannelSecret({ secret: "", secretEnv: " WE_COM_TEST_SECRET " }, existing);
    expect(r).toEqual({ ok: true, fields: { secretEnv: "WE_COM_TEST_SECRET" } });
  });
  test("masked + 无新 env → 继承存量 secretEnv（env 频道回显回存不降级）", () => {
    const r = mergeChannelSecret({ secret: "", secretEnv: "" }, { secretEnv: "WE_COM_TEST_SECRET" });
    expect(r).toEqual({ ok: true, fields: { secretEnv: "WE_COM_TEST_SECRET" } });
  });
  test("全新频道且两者皆无 → ok:false（路由层 400）", () => {
    expect(mergeChannelSecret({ secret: "" }, undefined).ok).toBe(false);
    expect(mergeChannelSecret({ secret: "***2345" }, undefined).ok).toBe(false);
  });
});

describe("resolveChannelSecret / envVarNameFor", () => {
  test("secretEnv 优先读 env；未设置返回空（连接层 fail-closed）", () => {
    expect(resolveChannelSecret({ secretEnv: "WE_COM_TEST_SECRET", secret: "plain" })).toBe("");
    process.env.WE_COM_TEST_SECRET = "envval";
    expect(resolveChannelSecret({ secretEnv: "WE_COM_TEST_SECRET", secret: "plain" })).toBe("envval");
    expect(resolveChannelSecret({ secret: "plain" })).toBe("plain"); // 无 env 回明文（存量兼容）
  });
  test("频道名 → WE_COM_<NAME>_SECRET（非 ASCII 折叠 _）", () => {
    expect(envVarNameFor("日志机器人")).toBe("WE_COM_______SECRET");
    expect(envVarNameFor("ops-bot 2")).toBe("WE_COM_OPS_BOT_2_SECRET");
  });
});
