// jenkins.test.ts — 首个 DeployAdapter 实现的请求构造 / 响应解析 / 状态回读（G-1）
// 纪律：**不发真实 HTTP**——所有网络调用经注入的 fetchImpl 替身；凭据用注入值或临时文件，不读真实 ~/.config。
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JenkinsAdapter, parseCredConf, jobPath, planTrigger, parseCrumb, parseQueueLocation,
  normalizeQueueItem, normalizeBuildStatus, buildDeployId, parseDeployId, resolveCreds,
} from "./jenkins";

// ---------- 假 HTTP：按 URL 片段路由，记录每次调用 ----------
type Route = any | ((url: string, init?: RequestInit) => Response | Promise<Response>);
function fakeFetch(routes: Record<string, Route>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const impl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    for (const [pat, resp] of Object.entries(routes)) {
      if (!url.includes(pat)) continue;
      if (typeof resp === "function") return resp(url, init);
      const status = resp?.status ?? 200;
      return new Response(JSON.stringify(resp?.body ?? resp ?? {}), {
        status,
        headers: { "content-type": "application/json", ...(resp?.headers ?? {}) },
      });
    }
    return new Response("not found", { status: 404 });
  };
  return { impl, calls };
}

const CREDS = { url: "https://ci.test/", user: "u1", token: "t1" };
const noSleep = async () => {};

let savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["JENKINS_URL", "JENKINS_USER", "JENKINS_TOKEN"];
beforeEach(() => { savedEnv = {}; for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => { for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } });

// ---------- 纯函数 ----------

describe("parseCredConf：凭据文件解析（与 skill 的 . conf 同格式）", () => {
  test("KEY=VALUE / export 前缀 / 注释 / 空行 / 成对引号", () => {
    const out = parseCredConf(`
# 注释行
JENKINS_URL=https://ci.example.com
export JENKINS_USER="user-a"
JENKINS_TOKEN='tok-a'
  空行与无效行忽略
JENKINS_TOKEN=last-wins
`);
    expect(out.JENKINS_URL).toBe("https://ci.example.com");
    expect(out.JENKINS_USER).toBe("user-a");
    expect(out.JENKINS_TOKEN).toBe("last-wins");
    expect(Object.keys(out).length).toBe(3);
  });
  test("空文本 → 空对象（不抛错）", () => {
    expect(parseCredConf("")).toEqual({});
  });
});

describe("jobPath / deployId", () => {
  test("folder 层级 → a/job/b，每段编码（防注入与空格）", () => {
    expect(jobPath("team/app")).toBe("team/job/app");
    expect(jobPath("team/a b")).toBe("team/job/a%20b");
    expect(jobPath("/x/")).toBe("x");
  });
  test("deployId 编码/解码往返（targetId 里可含 # 之外任意字符）", () => {
    const id = buildDeployId("team/app", "42");
    expect(id).toBe("team/app#42");
    expect(parseDeployId(id)).toEqual({ targetId: "team/app", ref: "42" });
    expect(parseDeployId(buildDeployId("j", "queue:77"))).toEqual({ targetId: "j", ref: "queue:77" });
  });
  test("不可解析的 deployId → null（不猜）", () => {
    expect(parseDeployId("no-hash")).toBeNull();
    expect(parseDeployId("#42")).toBeNull();
    expect(parseDeployId("job#")).toBeNull();
    expect(parseDeployId("")).toBeNull();
  });
});

describe("parseCrumb：两种字段名/层级形态都认（踩坑记录 2）", () => {
  test("顶层 crumbRequestField 形态", () => {
    expect(parseCrumb({ crumb: "abc", crumbRequestField: "Jenkins-Crumb" })).toEqual({ field: "Jenkins-Crumb", value: "abc" });
  });
  test("嵌 data 的 crumbFieldName 形态", () => {
    expect(parseCrumb({ data: { crumb: "xyz", crumbFieldName: "X-Crumb" } })).toEqual({ field: "X-Crumb", value: "xyz" });
  });
  test("无 crumb（实例未开 CSRF）→ null", () => {
    expect(parseCrumb({})).toBeNull();
    expect(parseCrumb(null)).toBeNull();
  });
});

describe("planTrigger：触发请求构造", () => {
  test("有参数 → buildWithParameters；人工选的环境覆盖目标同名参数；带 Basic 认证与 crumb 头", () => {
    const p = planTrigger({
      baseUrl: "https://ci.test/", targetId: "team/app", params: { branch: "origin/main", env: "old" },
      environment: "prestg", envParam: "env", crumb: { field: "Jenkins-Crumb", value: "c1" }, user: "u", token: "t",
    });
    expect(p.url).toBe("https://ci.test/job/team/job/app/buildWithParameters");
    expect(p.params).toEqual({ branch: "origin/main", env: "prestg" }); // 人拍板 > 配置缺省
    expect(p.headers["Jenkins-Crumb"]).toBe("c1");
    expect(p.headers.authorization).toBe(`Basic ${btoa("u:t")}`);
    expect(p.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  });
  test("无参数无环境 → 走 build（不带表单体）；无 crumb 时不出该头", () => {
    const p = planTrigger({ baseUrl: "https://ci.test", targetId: "job-1" });
    expect(p.url).toBe("https://ci.test/job/job-1/build");
    expect(p.params).toEqual({});
    expect(p.headers["Jenkins-Crumb"]).toBeUndefined();
    expect(p.headers["content-type"]).toBeUndefined();
  });
  test("envParam 可配：改名后环境按新参数名下发", () => {
    const p = planTrigger({ baseUrl: "https://ci.test", targetId: "j", environment: "e1", envParam: "TARGET_ENV" });
    expect(p.params).toEqual({ TARGET_ENV: "e1" });
  });
});

describe("响应解析：队列项 / 构建状态 / Location", () => {
  test("normalizeQueueItem：分配前只有 why，分配后有构建号与 url", () => {
    expect(normalizeQueueItem({ why: "等待可用执行机" })).toEqual({ why: "等待可用执行机" });
    expect(normalizeQueueItem({ executable: { number: 42, url: "https://ci.test/job/j/42/" } }))
      .toEqual({ buildNumber: 42, url: "https://ci.test/job/j/42/" });
    expect(normalizeQueueItem({ cancelled: true }).cancelled).toBe(true);
  });
  test("normalizeBuildStatus：building→running；SUCCESS→success；其他 result→failure；无结果→unknown", () => {
    expect(normalizeBuildStatus({ building: true }).state).toBe("running");
    expect(normalizeBuildStatus({ building: false, result: "SUCCESS" })).toMatchObject({ state: "success" });
    expect(normalizeBuildStatus({ building: false, result: "FAILURE" })).toMatchObject({ state: "failure" });
    expect(normalizeBuildStatus({ building: false, result: "ABORTED" }).state).toBe("failure");
    expect(normalizeBuildStatus({ building: false, result: null }).state).toBe("unknown");
    expect(normalizeBuildStatus({}).state).toBe("unknown");
  });
  test("parseQueueLocation：头名大小写不敏感，缺失返回空串", () => {
    expect(parseQueueLocation(new Response("", { status: 201, headers: { location: "https://ci.test/queue/item/7/" } }))).toBe("https://ci.test/queue/item/7/");
    expect(parseQueueLocation(new Response("", { status: 201 }))).toBe("");
    expect(parseQueueLocation({})).toBe("");
  });
});

describe("resolveCreds：环境变量 / 凭据文件 / 注入的解析顺序", () => {
  test("凭据文件（KEY=VALUE）→ 可用；缺失项如实报出", () => {
    const dir = mkdtempSync(join(tmpdir(), "jenkins-cred-"));
    const file = join(dir, "cred.conf");
    writeFileSync(file, "JENKINS_URL=https://ci.file\nJENKINS_USER=fu\nJENKINS_TOKEN=ft\n");
    try {
      const r = resolveCreds({ confFile: file });
      expect(r.creds).toEqual({ url: "https://ci.file", user: "fu", token: "ft" });
      expect(r.missing).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("文件缺失 + 无环境变量 → missing 列出三项（不抛错，由调用方报明确原因）", () => {
    const r = resolveCreds({ confFile: join(tmpdir(), "no-such-jenkins.conf") });
    expect(r.missing).toEqual(["url", "user", "token"]);
  });
  test("环境变量优先于凭据文件；options.env 变量名可改名", () => {
    const dir = mkdtempSync(join(tmpdir(), "jenkins-cred2-"));
    const file = join(dir, "c.conf");
    writeFileSync(file, "JENKINS_URL=https://ci.file\nJENKINS_USER=fu\nJENKINS_TOKEN=ft\nMY_URL=https://ci.env\n");
    process.env.JENKINS_USER = "env-user";
    try {
      const r = resolveCreds({ confFile: file });
      expect(r.creds.user).toBe("env-user");
      expect(r.creds.url).toBe("https://ci.file");
      const r2 = resolveCreds({ confFile: file, options: { urlEnv: "MY_URL" } });
      expect(r2.creds.url).toBe("https://ci.env");
    } finally { delete process.env.JENKINS_USER; rmSync(dir, { recursive: true, force: true }); }
  });
});

// ---------- 适配器行为（注入 fetchImpl，不发真实 HTTP） ----------

const okQueue = (n: number) => ({ executable: { number: n, url: `https://ci.test/job/job-1/${n}/` } });

describe("JenkinsAdapter.deploy：触发请求 + 等待构建号", () => {
  test("取 crumb → POST buildWithParameters（含环境参数）→ 轮询队列项拿到构建号 → deployId=target#num", async () => {
    const { impl, calls } = fakeFetch({
      "/crumbIssuer/api/json": { crumb: "crumb-1", crumbRequestField: "Jenkins-Crumb" },
      "/buildWithParameters": { status: 201, headers: { location: "https://ci.test/queue/item/77/" }, body: {} },
      "/queue/item/77/api/json": okQueue(9),
    });
    const a = new JenkinsAdapter({ fetchImpl: impl, creds: CREDS, sleep: noSleep, queueWaitMs: 50, queuePollMs: 1 });
    const h = await a.deploy({ ticketId: "T-1", project: "p", environment: "prestg", target: { id: "job-1", params: { branch: "origin/main" } } });
    expect(h.deployId).toBe("job-1#9");
    expect(h.url).toBe("https://ci.test/job/job-1/9/");
    const post = calls.find((c) => c.url.includes("buildWithParameters"))!;
    expect(post.init?.method).toBe("POST");
    expect(String(post.init?.body)).toContain("env=prestg");
    expect(String(post.init?.body)).toContain("branch=origin%2Fmain");
    expect((post.init?.headers as Record<string, string>)["Jenkins-Crumb"]).toBe("crumb-1");
    expect((post.init?.headers as Record<string, string>).authorization).toStartWith("Basic ");
  });

  test("队列一直不分配（窗口内）→ deployId 记 queue:<id>，后续可继续追", async () => {
    const { impl } = fakeFetch({
      "/crumbIssuer/api/json": { crumb: "c" },
      "/buildWithParameters": { status: 201, headers: { location: "https://ci.test/queue/item/88/" }, body: {} },
      "/queue/item/88/api/json": { why: "等待执行机" },
    });
    const a = new JenkinsAdapter({ fetchImpl: impl, creds: CREDS, sleep: noSleep, queueWaitMs: 0, queuePollMs: 1 });
    const h = await a.deploy({ ticketId: "T-2", target: { id: "job-1", params: { branch: "origin/main" } } });
    expect(h.deployId).toBe("job-1#queue:88");
  });

  test("凭据缺失 → 抛明确错误（不静默、不发请求）", async () => {
    const { impl, calls } = fakeFetch({});
    const a = new JenkinsAdapter({ fetchImpl: impl, confFile: join(tmpdir(), "no-jenkins-conf"), sleep: noSleep });
    await expect(a.deploy({ ticketId: "T-3", target: { id: "job-1" } })).rejects.toThrow(/发布凭据缺失/);
    expect(calls.length).toBe(0);
  });

  test("触发被拒（403）→ 抛带排查提示的错误（凭据/参数名/crumb）", async () => {
    const { impl } = fakeFetch({ "/crumbIssuer/api/json": { crumb: "c" }, "/buildWithParameters": { status: 403, body: {} } });
    const a = new JenkinsAdapter({ fetchImpl: impl, creds: CREDS, sleep: noSleep });
    await expect(a.deploy({ ticketId: "T-4", environment: "e", target: { id: "job-1" } })).rejects.toThrow(/403.*凭据/);
  });

  test("crumb 接口挂掉不致命：仍能触发（实例可能未开 CSRF 保护）", async () => {
    const { impl, calls } = fakeFetch({
      "/crumbIssuer/api/json": { status: 500, body: {} },
      "/buildWithParameters": { status: 201, headers: { location: "https://ci.test/queue/item/1/" }, body: {} },
      "/queue/item/1/api/json": okQueue(3),
    });
    const a = new JenkinsAdapter({ fetchImpl: impl, creds: CREDS, sleep: noSleep, queueWaitMs: 20, queuePollMs: 1 });
    expect((await a.deploy({ ticketId: "T-5", environment: "e", target: { id: "job-1" } })).deployId).toBe("job-1#3");
    const post = calls.find((c) => c.url.includes("buildWithParameters"))!;
    expect((post.init?.headers as Record<string, string>)["Jenkins-Crumb"]).toBeUndefined();
  });
});

describe("JenkinsAdapter.status：构建状态回读", () => {
  const a = (routes: Record<string, Route>) => new JenkinsAdapter({ fetchImpl: fakeFetch(routes).impl, creds: CREDS });

  test("构建中 → running；成功 → success；失败 → failure", async () => {
    expect((await a({ "/job/job-1/5/api/json": { building: true } }).status("job-1#5")).state).toBe("running");
    expect((await a({ "/job/job-1/5/api/json": { building: false, result: "SUCCESS" } }).status("job-1#5")).state).toBe("success");
    expect((await a({ "/job/job-1/5/api/json": { building: false, result: "FAILURE" } }).status("job-1#5")).state).toBe("failure");
  });

  test("folder 目标按 a/job/b 拼路径回读", async () => {
    const { impl, calls } = fakeFetch({ "/job/team/job/app/7/api/json": { building: false, result: "SUCCESS" } });
    const ad = new JenkinsAdapter({ fetchImpl: impl, creds: CREDS });
    expect((await ad.status("team/app#7")).state).toBe("success");
    expect(calls[0].url).toContain("/job/team/job/app/7/api/json");
  });

  test("排队态 deployId（queue:<id>）→ 未分配构建号时如实 running + 排队原因", async () => {
    const st = await a({ "/queue/item/88/api/json": { why: "等待执行机" } }).status("job-1#queue:88");
    expect(st.state).toBe("running");
    expect(st.detail).toContain("等待执行机");
  });

  test("队列项已过期（404）→ unknown + 可操作提示（不谎报成功/失败）", async () => {
    const st = await a({}).status("job-1#queue:88");
    expect(st.state).toBe("unknown");
    expect(st.detail).toMatch(/过期/);
  });

  test("回读 HTTP 异常 → unknown + 原因；不可解析的 deployId → unknown", async () => {
    const st = await a({ "/job/job-1/5/api/json": { status: 500, body: {} } }).status("job-1#5");
    expect(st.state).toBe("unknown");
    expect(st.detail).toContain("状态回读失败");
    expect((await a({}).status("garbage")).state).toBe("unknown");
  });

  test("凭据缺失时回读 → unknown（不抛错，编排层继续如实落盘）", async () => {
    const st = await new JenkinsAdapter({ fetchImpl: fakeFetch({}).impl, confFile: join(tmpdir(), "none.conf") }).status("job-1#5");
    expect(st.state).toBe("unknown");
    expect(st.detail).toContain("凭据缺失");
  });
});
