// credfile.test.ts — 凭据文件合并写（600/保留无关键）/脱敏摘要/jobs 与 test-connection（mock，不发真实网络）
// jenkins.ts 的凭据面是零 token 断言的源头：真实值只落凭据文件，任何返回值/错误里都不得出现。
import { describe, expect, test, afterAll } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mergeCredFile, credSummary, testConnection, parseCredConf, serializeCredConf, JenkinsAdapter,
  type FetchLike,
} from "./jenkins";
import { maskUserTail } from "./mask";

const dir = mkdtempSync(join(tmpdir(), "deploy-cred-"));
const TOKEN = "tk-NEW-SECRET-abcdef0123";
const OLD_TOKEN = "tk-old-9999";
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// 清掉本机可能导出的 Jenkins 环境变量（凭据解析链 env 优先，测试要确定性）
const ENV_KEYS = ["JENKINS_URL", "JENKINS_USER", "JENKINS_TOKEN"];
const savedEnv: Record<string, string | undefined> = {};
const stripEnv = () => { for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; } };
const restoreEnv = () => { for (const k of ENV_KEYS) { if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k]; else delete process.env[k]; } };

describe("mergeCredFile：合并语义 + 600 权限", () => {
  test("新文件：三键写入 + chmod 600 + created 标记（io 注入，纯单测）", () => {
    stripEnv();
    const p = join(dir, "new.conf");
    const chmodCalls: [string, number][] = [];
    const r = mergeCredFile({
      path: p,
      patch: { url: "https://ci.test", user: "u1", token: TOKEN },
      readFile: () => { throw new Error("missing"); },
      writeFile: (f, s) => { writeFileSync(f, s); },
      chmod: (f, m) => chmodCalls.push([f, m]),
    });
    expect(r.created).toBe(true);
    expect(r.updatedKeys).toEqual(["JENKINS_URL", "JENKINS_USER", "JENKINS_TOKEN"]);
    expect(parseCredConf(readFileSync(p, "utf8"))).toEqual({ JENKINS_URL: "https://ci.test", JENKINS_USER: "u1", JENKINS_TOKEN: TOKEN });
    expect(chmodCalls).toEqual([[p, 0o600]]);
    restoreEnv();
  });
  test("合并保留无关键：OTHER_KEY 原样、只动 patch 里非空的三键", () => {
    stripEnv();
    const p = join(dir, "merged.conf");
    writeFileSync(p, `OTHER_KEY=keep-me\nJENKINS_URL=https://old\nJENKINS_TOKEN=${OLD_TOKEN}\n# 注释行会被 parse 丢弃但保留语义上的“其他内容不背书”\n`);
    const r = mergeCredFile({ path: p, patch: { user: "u2", token: TOKEN } });
    expect(r.created).toBe(false);
    expect(r.updatedKeys).toEqual(["JENKINS_USER", "JENKINS_TOKEN"]); // url 未提交 → 不动
    const rec = parseCredConf(readFileSync(p, "utf8"));
    expect(rec.OTHER_KEY).toBe("keep-me");
    expect(rec.JENKINS_URL).toBe("https://old"); // 保留
    expect(rec.JENKINS_USER).toBe("u2");
    expect(rec.JENKINS_TOKEN).toBe(TOKEN); // 覆盖
    expect(rec.JENKINS_TOKEN).not.toBe(OLD_TOKEN);
    restoreEnv();
  });
  test("空值 patch = 全不动（UI「留空不更新」语义）；chmod 总是执行（旧文件 644 也收紧）", () => {
    stripEnv();
    const p = join(dir, "noop.conf");
    writeFileSync(p, "JENKINS_TOKEN=untouched\n");
    const chmodCalls: [string, number][] = [];
    const r = mergeCredFile({ path: p, patch: { user: "  ", token: "" }, chmod: (f, m) => chmodCalls.push([f, m]) });
    expect(r.updatedKeys).toEqual([]);
    expect(parseCredConf(readFileSync(p, "utf8")).JENKINS_TOKEN).toBe("untouched");
    expect(chmodCalls.at(-1)?.[1]).toBe(0o600);
    restoreEnv();
  });
  test("值含换行/井号 → 拒绝写入（KEY=VALUE 格式写不下就明说，不静默截断）", () => {
    const calls: unknown[] = [];
    expect(() => mergeCredFile({ path: join(dir, "bad.conf"), patch: { token: "a\nb" }, writeFile: () => calls.push(1) })).toThrow(/换行或井号/);
    expect(() => mergeCredFile({ path: join(dir, "bad.conf"), patch: { token: "a#b" }, writeFile: () => calls.push(1) })).toThrow(/换行或井号/);
    expect(calls).toEqual([]); // 校验失败不落盘
  });
  test("~ 路径按 HOME 展开；真实 fs 下权限确实是 600", () => {
    stripEnv();
    const home = join(dir, "home");
    const r = mergeCredFile({ path: "~/.config/jenkins-dev.conf", patch: { token: TOKEN }, home });
    expect(r.path).toBe(join(home, ".config/jenkins-dev.conf"));
    expect(statSync(r.path).mode & 0o777).toBe(0o600); // 硬性安全要求：凭据文件 600
    restoreEnv();
  });
});

describe("credSummary：脱敏摘要（零 token 源头）", () => {
  test("凭据文件有 token/user → hasToken 布尔 + userMasked 尾4位；响应/JSON 无明文", () => {
    stripEnv();
    const conf = join(dir, "sum.conf");
    writeFileSync(conf, `JENKINS_URL=https://ci.sum\nJENKINS_USER=someone\nJENKINS_TOKEN=${OLD_TOKEN}\n`);
    const s = credSummary({ url: "https://ci.sum", credFile: conf }, undefined, { readFile: (p) => readFileSync(p, "utf8"), home: dir });
    expect(s.hasToken).toBe(true);
    expect(s.userMasked).toBe(maskUserTail("someone"));
    expect(s.url).toBe("https://ci.sum");
    expect(s.credFile).toBe(conf);
    expect(JSON.stringify(s)).not.toContain(OLD_TOKEN);
    expect(JSON.stringify(s)).not.toContain("someone");
    restoreEnv();
  });
  test("无凭据（无文件无 env）→ hasToken:false、userMasked 空（不是 null/undefined，UI 可判空）", () => {
    stripEnv();
    const s = credSummary({ url: "https://x" }, undefined, { readFile: () => { throw new Error("missing"); }, home: dir });
    expect(s.hasToken).toBe(false);
    expect(s.userMasked).toBe("");
    expect(JSON.stringify(s)).not.toContain("null");
    restoreEnv();
  });
});

// ---------- mock fetch（不发真实网络） ----------
const jsonRes = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetchJson = (routes: Record<string, { status: number; body?: unknown; fail?: Error }>): FetchLike => async (input) => {
  const url = String(input);
  const hit = Object.entries(routes).find(([k]) => url.includes(k));
  if (!hit) return jsonRes(404, {});
  if (hit[1].fail) throw hit[1].fail;
  return jsonRes(hit[1].status, hit[1].body ?? {});
};

describe("JenkinsAdapter.jobs（清单代理的错误三分类）", () => {
  test("成功 → job 名数组（tree=jobs[name]）", async () => {
    const a = new JenkinsAdapter({ fetchImpl: fetchJson({ "/api/json": { status: 200, body: { jobs: [{ name: "job-a" }, { name: "job-b" }, { name: "" }] } } }), creds: { url: "https://j.test", user: "u", token: "t" } });
    expect(await a.jobs()).toEqual(["job-a", "job-b"]);
  });
  test("401 → 「凭据无效或权限不足」人话（不回显 url 里的凭据——url 本就无凭据）", async () => {
    const a = new JenkinsAdapter({ fetchImpl: fetchJson({ "/api/json": { status: 401 } }), creds: { url: "https://j.test", user: "u", token: "bad" } });
    await expect(a.jobs()).rejects.toMatchObject({ message: expect.stringMatching(/凭据无效或权限不足/) });
  });
  test("超时/网络错误 → 「连接失败或超时」人话", async () => {
    const a = new JenkinsAdapter({ fetchImpl: fetchJson({ "/api/json": { status: 0, fail: new Error("The operation was aborted due to timeout") } }), creds: { url: "https://j.test", user: "u", token: "t" } });
    await expect(a.jobs()).rejects.toMatchObject({ message: expect.stringMatching(/连接失败或超时/) });
  });
  test("凭据缺失 → 「凭据缺失」+ 指向配置动作（不发请求）", async () => {
    stripEnv();
    const a = new JenkinsAdapter({ confFile: join(dir, "nope.conf"), readFile: () => { throw new Error("missing"); }, home: dir });
    await expect(a.jobs()).rejects.toMatchObject({ message: expect.stringMatching(/凭据缺失/) });
    restoreEnv();
  });
});

describe("testConnection（crumbIssuer 验连通+认证）", () => {
  test("成功：ok + httpStatus + latencyMs + jobCount（尽力而为）", async () => {
    stripEnv();
    const r = await testConnection({
      url: "https://j.test", user: "u", token: "tk-not-for-echo-777",
      fetchImpl: fetchJson({
        "crumbIssuer": { status: 200, body: { crumb: "c", crumbRequestField: "Jenkins-Crumb" } },
        "tree=jobs[name]": { status: 200, body: { jobs: [{ name: "a" }, { name: "b" }, { name: "c" }] } },
      }),
    });
    expect(r.ok).toBe(true);
    expect(r.httpStatus).toBe(200);
    expect(r.jobCount).toBe(3);
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(r)).not.toContain("tk-not-for-echo-777"); // token 不出现在结果
    restoreEnv();
  });
  test("401 → ok:false + httpStatus + 人话（查 user/token）", async () => {
    stripEnv();
    const r = await testConnection({ url: "https://j.test", user: "u", token: "bad", fetchImpl: fetchJson({ crumbIssuer: { status: 401 } }) });
    expect(r.ok).toBe(false);
    expect(r.httpStatus).toBe(401);
    expect(r.error).toMatch(/凭据无效或权限不足/);
    restoreEnv();
  });
  test("超时 → ok:false + 「连接超时」人话", async () => {
    stripEnv();
    const r = await testConnection({ url: "https://j.test", user: "u", token: "t", fetchImpl: fetchJson({ crumbIssuer: { status: 0, fail: new Error("The operation was aborted due to timeout") } }) });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/连接超时/);
    restoreEnv();
  });
  test("凭据缺失（url/user/token 拼不齐）→ ok:false 不发请求", async () => {
    stripEnv();
    const r = await testConnection({ options: {}, confFile: join(dir, "nope.conf"), readFile: () => { throw new Error("missing"); }, home: dir });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/凭据缺失/);
    expect(r.httpStatus).toBeUndefined();
    restoreEnv();
  });
});

describe("凭据文件格式互逆（parse ↔ serialize，与 skill 共用）", () => {
  test("serialize 后 parse 回原记录；含 export 前缀/引号的老文件也能读", () => {
    const rec = { A: "1", B: "two words" };
    expect(parseCredConf(serializeCredConf(rec))).toEqual(rec);
    expect(parseCredConf(`export C="quoted"\n# comment\nD=plain\n`)).toEqual({ C: "quoted", D: "plain" });
  });
});
