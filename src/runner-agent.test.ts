// runner-agent.test.ts — 模式 C H3：本机代理单测（能力自检/七件工具真实执行/确认卡两路径/注册与退避）
// 隔离口径：状态文件与临时文件全部走 tmp；确认卡依赖 stdin 非交互默认拒绝的语义（测试进程 stdin 非 TTY）。
//   「允许」路径用 env AGENT_RUNNER_AUTO_APPROVE=1（信任模式）注入；bash 只跑瞬时短命令（echo/sleep 0.2）。
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CORE_CAPABILITIES, PROBE_BINARIES, RESULT_MAX_BYTES,
  probeCapabilities, truncateOutput, executeTool, registerAgent, runAgent,
  centerUrlFrom, runnerNameFrom, netsFrom, pollIntervalFrom, autoApproveFrom, stateFileFrom, loadState, saveState,
  type AgentEnv,
} from "./runner-agent";

let DIR: string;
let STATE_FILE: string;
beforeEach(() => { DIR = mkdtempSync(join(tmpdir(), "runner-agent-test-")); STATE_FILE = join(DIR, "state.json"); });
afterEach(() => { rmSync(DIR, { recursive: true, force: true }); });

const envWith = (over: AgentEnv = {}): AgentEnv => ({
  TEAM_PI_CENTER_URL: "http://127.0.0.1:9800",
  AGENT_RUNNER_STATE_FILE: STATE_FILE,
  ...over,
});

describe("环境读取（env 函数式取值）", () => {
  test("centerUrl 去尾斜杠；名字归一（hostname 兜底、非法字符折 -、截 32 位）；nets/poll/autoApprove", () => {
    expect(centerUrlFrom({ TEAM_PI_CENTER_URL: "http://x:9800/" })).toBe("http://x:9800");
    expect(centerUrlFrom({})).toBe("");
    const name = runnerNameFrom({ AGENT_RUNNER_NAME: "My Book.Pro 2" });
    expect(name).toMatch(/^[a-z0-9][a-z0-9_-]{0,31}$/);
    expect(runnerNameFrom({ AGENT_RUNNER_NAME: "-bad lead" })).not.toMatch(/^-/);
    expect(netsFrom({ AGENT_RUNNER_NETS: " 10.9.0.0/16 ,, 192.168.1.0/24 " })).toEqual(["10.9.0.0/16", "192.168.1.0/24"]);
    expect(netsFrom({})).toEqual([]);
    expect(pollIntervalFrom({})).toBe(30_000);
    expect(pollIntervalFrom({ AGENT_RUNNER_POLL_MS: "250" })).toBe(250);
    expect(autoApproveFrom({ AGENT_RUNNER_AUTO_APPROVE: "1" })).toBe(true);
    expect(autoApproveFrom({})).toBe(false);
    expect(stateFileFrom(envWith())).toBe(STATE_FILE);
  });
});

describe("能力自检（probeCapabilities）", () => {
  test("核心七件必声明且顺序稳定；探测项只增不删、来自探测清单", () => {
    const caps = probeCapabilities();
    expect(caps.slice(0, CORE_CAPABILITIES.length)).toEqual(CORE_CAPABILITIES); // 必声明
    const extra = caps.slice(CORE_CAPABILITIES.length);
    for (const c of extra) expect(PROBE_BINARIES).toContain(c); // 探测项 ⊆ 探测清单（只声明真有的）
  });
});

describe("输出截断（truncateOutput）", () => {
  test("未超限原样返回；超限截断并标 truncated；码点边界不切坏中文", () => {
    const { text, truncated } = truncateOutput("hello");
    expect(text).toBe("hello");
    expect(truncated).toBe(false);
    const big = "汉".repeat(100_000); // 300KB UTF-8
    const r = truncateOutput(big, RESULT_MAX_BYTES);
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.text, "utf8")).toBeLessThanOrEqual(RESULT_MAX_BYTES);
    expect(r.text.endsWith("汉")).toBe(true); // 边界回退到码点起点，尾部是完整字
  });
});

describe("只读工具（read/ls/grep/find）", () => {
  test("read：真实读临时文件返回内容；不存在结构化报错；目录引导用 ls；超限截断", async () => {
    const f = join(DIR, "a.txt");
    writeFileSync(f, "第一行\n第二行\n");
    expect(await executeTool("read", { path: f }, { env: envWith() }))
      .toEqual({ ok: true, result: "第一行\n第二行\n", truncated: false });
    expect((await executeTool("read", { path: join(DIR, "missing.txt") }, { env: envWith() })).error).toContain("不存在");
    expect((await executeTool("read", { path: DIR }, { env: envWith() })).error).toContain("目录");
    const big = join(DIR, "big.txt");
    writeFileSync(big, "x".repeat(RESULT_MAX_BYTES + 100));
    const r = await executeTool("read", { path: big }, { env: envWith() });
    expect(r.ok && r.truncated).toBe(true);
    expect((await executeTool("read", {}, { env: envWith() })).error).toContain("path");
  });

  test("ls/grep/find：真实目录上跑通（含无匹配的正常语义与参数缺失报错）", async () => {
    mkdirSync(join(DIR, "sub"));
    writeFileSync(join(DIR, "sub", "x.ts"), "const a = 1;\n");
    writeFileSync(join(DIR, "y.md"), "# hi\n");
    const ls = await executeTool("ls", { path: DIR }, { env: envWith() });
    expect(ls.ok && ls.result).toContain("d sub");
    const grep = await executeTool("grep", { pattern: "const a", path: DIR }, { env: envWith() });
    expect(grep.ok && grep.result).toContain("x.ts");
    expect((await executeTool("grep", { pattern: "不存在的东西", path: DIR }, { env: envWith() })).result).toContain("无匹配");
    const find = await executeTool("find", { glob: "*.md", path: DIR }, { env: envWith() });
    expect(find.ok && find.result).toContain("y.md");
    expect((await executeTool("grep", { path: DIR }, { env: envWith() })).error).toContain("pattern");
    expect((await executeTool("find", { path: DIR }, { env: envWith() })).error).toContain("glob");
  });
});

describe("写类工具与确认卡（安全核心）", () => {
  test("非交互 stdin（测试进程）默认拒绝：write/edit/bash 都拿「用户拒绝执行」且文件未被改", async () => {
    const f = join(DIR, "w.txt");
    const w = await executeTool("write", { path: f, content: "x" }, { env: envWith() });
    expect(w).toEqual({ ok: false, error: "用户拒绝执行" });
    expect(existsSync(f)).toBe(false);
    writeFileSync(f, "old\n");
    const e = await executeTool("edit", { path: f, oldText: "old", newText: "new" }, { env: envWith() });
    expect(e).toEqual({ ok: false, error: "用户拒绝执行" });
    expect(readFileSync(f, "utf8")).toBe("old\n");
    const b = await executeTool("bash", { command: "touch marker" }, { env: envWith() });
    expect(b).toEqual({ ok: false, error: "用户拒绝执行" });
    expect(existsSync(join(DIR, "marker"))).toBe(false);
  });

  test("信任模式（AUTO_APPROVE=1）：write 建父目录写入；edit 唯一替换；bash echo 真实执行", async () => {
    const env = envWith({ AGENT_RUNNER_AUTO_APPROVE: "1" });
    const f = join(DIR, "deep", "dir", "w.txt");
    const w = await executeTool("write", { path: f, content: "内容" }, { env });
    expect(w.ok).toBe(true);
    expect(readFileSync(f, "utf8")).toBe("内容");
    const e = await executeTool("edit", { path: f, oldText: "内容", newText: "已改" }, { env });
    expect(e.ok).toBe(true);
    expect(readFileSync(f, "utf8")).toBe("已改");
    const b = await executeTool("bash", { command: "echo runner-bash-ok" }, { env });
    expect(b.ok && b.result).toContain("runner-bash-ok");
    expect(b.result).toContain("exit=0");
  });

  test("edit 前置校验：oldText 0 次/多次都拒绝且不动文件（确认卡之前就挡）", async () => {
    const env = envWith({ AGENT_RUNNER_AUTO_APPROVE: "1" });
    const f = join(DIR, "e.txt");
    writeFileSync(f, "dup dup\n");
    expect((await executeTool("edit", { path: f, oldText: "dup", newText: "x" }, { env })).error).toContain("2 次");
    expect((await executeTool("edit", { path: f, oldText: "absent", newText: "x" }, { env })).error).toContain("未找到");
    expect(readFileSync(f, "utf8")).toBe("dup dup\n");
  });

  test("bash 超时控制：慢命令被终止并回结构化超时错误；参数缺失报错", async () => {
    const env = envWith({ AGENT_RUNNER_AUTO_APPROVE: "1" });
    const r = await executeTool("bash", { command: "sleep 1", timeoutMs: 1000 }, { env });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("超时");
    expect((await executeTool("bash", {}, { env })).error).toContain("command");
  }, 10_000);

  test("未知工具结构化拒绝（中心按能力声明匹配，正常不该到达）", async () => {
    const r = await executeTool("browser_open", {}, { env: envWith() });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("不支持");
  });
});

describe("身份状态文件（复用 id/token）", () => {
  test("saveState 落盘 600；loadState 回读一致；坏文件回落 null", () => {
    const env = envWith();
    saveState({ centerUrl: "http://x", runnerId: "r-1", token: "t", name: "n", capabilities: ["bash"], savedAt: 1 }, env);
    expect(statSync(STATE_FILE).mode & 0o777).toBe(0o600);
    expect(loadState(env)).toMatchObject({ runnerId: "r-1", token: "t", centerUrl: "http://x" });
    writeFileSync(STATE_FILE, "{ broken");
    expect(loadState(env)).toBeNull();
  });
});

describe("注册（registerAgent）", () => {
  test("成功：POST /runner/register 载荷含 name/capabilities/nets → 存身份 + 状态文件", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = (async (_url: any, init: any) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ runnerId: "r-e2e", token: "tok-48".padEnd(48, "x") }), { status: 200 });
    }) as typeof fetch;
    const id = await registerAgent(fetchImpl, "http://center", {
      name: "agent-1", capabilities: ["bash", "read"], nets: ["10.0.0.0/8"], env: envWith(),
    });
    expect(id).toEqual({ runnerId: "r-e2e", token: "tok-48".padEnd(48, "x") });
    expect(bodies[0]).toMatchObject({ name: "agent-1", capabilities: ["bash", "read"], nets: ["10.0.0.0/8"] });
    expect(loadState(envWith())).toMatchObject({ runnerId: "r-e2e", centerUrl: "http://center" });
  });

  test("失败（HTTP 500 / 非 JSON）→ throw 结构化错误（重试由主循环退避负责）", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ error: "非法 runner 名" }), { status: 400 })) as unknown as typeof fetch;
    await expect(registerAgent(fetchImpl, "http://center", { name: "agent-1", capabilities: [], env: envWith() }))
      .rejects.toThrow(/注册失败（HTTP 400）.*非法 runner 名/);
    const fetch500 = (async () => new Response("bad gateway", { status: 502 })) as unknown as typeof fetch;
    await expect(registerAgent(fetch500, "http://center", { name: "agent-1", capabilities: [], env: envWith() }))
      .rejects.toThrow(/注册失败（HTTP 502）/);
    expect(loadState(envWith())).toBeNull(); // 失败不落状态
  });
});

describe("主循环（runAgent：注册/退避/401 重注册/优雅停止）", () => {
  test("断连退避：poll 网络错误按指数序列重试（2s→4s→8s…），shouldStop 停止", async () => {
    const sleeps: number[] = [];
    let polls = 0;
    const fetchImpl = (async (_url: any, init: any) => {
      if (String(_url).endsWith("/runner/register")) return new Response(JSON.stringify({ runnerId: "r-1", token: "t" }), { status: 200 });
      polls++;
      throw new Error("connection refused"); // poll 永远失败，靠 shouldStop 在第 3 次退避后停
    }) as typeof fetch;
    await runAgent({
      env: envWith(),
      fetchImpl,
      sleepImpl: async (ms) => { sleeps.push(ms); },
      shouldStop: () => polls >= 3,
    });
    expect(sleeps).toEqual([2000, 4000, 8000]); // 首次 2s，指数翻倍
  });

  test("poll 401 → 用同名重注册换 token（不丢身份不重启进程）", async () => {
    const registers: string[] = [];
    const fetchImpl = (async (url: any) => {
      if (String(url).endsWith("/runner/register")) {
        registers.push(`reg-${registers.length}`);
        return new Response(JSON.stringify({ runnerId: "r-same", token: registers.at(-1) }), { status: 200 });
      }
      // poll：第一次带旧 token → 401；之后 200
      return new Response(JSON.stringify({ ok: true, intervalMs: 30000, calls: [] }), { status: registers.length > 1 ? 200 : 401 });
    }) as typeof fetch;
    await runAgent({
      env: envWith(),
      fetchImpl,
      sleepImpl: async () => {},
      shouldStop: () => registers.length > 1,
    });
    expect(registers).toHaveLength(2); // 首注册 + 401 触发的重注册
  });

  test("有任务：并行执行 + 逐个回传 + 立即再 poll（read 真实读文件验证全链路参数流转）", async () => {
    const f = join(DIR, "task.txt");
    writeFileSync(f, "任务文件内容");
    const results: unknown[] = [];
    let pollCount = 0;
    const fetchImpl = (async (url: any, init: any) => {
      const u = String(url);
      if (u.endsWith("/runner/register")) return new Response(JSON.stringify({ runnerId: "r-1", token: "t" }), { status: 200 });
      if (u.endsWith("/runner/poll")) {
        pollCount++;
        if (pollCount === 1) return new Response(JSON.stringify({
          ok: true, intervalMs: 30000,
          calls: [
            { callId: "c-read", tool: "read", args: { path: f } },
            { callId: "c-echo", tool: "bash", args: { command: "echo task-bash-ok" } },
          ],
        }), { status: 200 });
        return new Response(JSON.stringify({ ok: true, intervalMs: 30000, calls: [] }), { status: 200 });
      }
      if (u.endsWith("/runner/result")) {
        results.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`unexpected ${u}`);
    }) as typeof fetch;
    let polls = 0;
    await runAgent({
      env: envWith({ AGENT_RUNNER_AUTO_APPROVE: "1" }),
      fetchImpl,
      sleepImpl: async () => {},
      shouldStop: () => ++polls > 3, // 第二轮 poll（处理完任务后立即再 poll）之后停
    });
    expect(results).toHaveLength(2);
    const readRes = results.find((r: any) => r.callId === "c-read") as any;
    expect(readRes).toMatchObject({ runnerId: "r-1", ok: true, result: "任务文件内容" });
    const bashRes = results.find((r: any) => r.callId === "c-echo") as any;
    expect(bashRes.ok && bashRes.result).toContain("task-bash-ok");
  }, 10_000);

  test("缺 TEAM_PI_CENTER_URL → 启动即结构化报错", async () => {
    await expect(runAgent({ env: { AGENT_RUNNER_STATE_FILE: STATE_FILE }, sleepImpl: async () => {} }))
      .rejects.toThrow(/TEAM_PI_CENTER_URL/);
  });
});

describe("chmodSync 兜底导入面（防止误删依赖）", () => {
  test("状态文件写后可被再次覆盖（saveState 幂等）", () => {
    const env = envWith();
    saveState({ centerUrl: "http://a", runnerId: "r-1", token: "t1", name: "n", capabilities: [], savedAt: 1 }, env);
    saveState({ centerUrl: "http://b", runnerId: "r-1", token: "t2", name: "n", capabilities: [], savedAt: 2 }, env);
    expect(loadState(env)).toMatchObject({ token: "t2" });
  });
});
