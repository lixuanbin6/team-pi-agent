// watchdog.integration.test.ts — B2 行为测试：工具结束后看门狗必须按「非工具」预算判死
//
// 复现的是线上形态：模型先调一个工具（tool_execution_start → 预算切到 20 分钟档），工具返回后
// 模型流静默断掉。修复前没有任何地方把预算切回 2 分钟档，要等 20 分钟才判死。
// 修复后 tool_execution_end → watchTouch(key,false)，应按 2 分钟档（这里缩短到 1.5s）判死。
//
// 时间线用环境变量缩短（仅测试）：工具档 60s（远大于测试时长，若误用工具档则测试必然超时失败）、
// 非工具档 1.5s、巡检 300ms。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ISO = process.env.PI_WORKFLOWS_ROOT ?? "";
// 未在隔离目录下运行（直接 bun test / CI 的单测阶段）：整份文件不求值——不建夹具、不起假模型、不起内核。
// 这些测试会往 PI_WORKFLOWS_ROOT 写配置并启动内核，隔离目录是它们唯一合法的运行环境。
// 显示为 skip 而不是 fail：裸跑时的退出码才能如实反映「单测是否通过」。
const ISO_OK = Boolean(ISO && ISO.includes("watchdog-it"));
if (!ISO_OK) {
  describe.skip("watchdog 集成（需隔离：scripts/run-integration.sh watchdog）", () => { test("未隔离，跳过", () => {}); });
} else {
const PORT = Number(process.env.TEAM_PI_PORT);
const BASE = `http://127.0.0.1:${PORT}`;
const AGENT_DIR = process.env.TEAM_PI_AGENT_DIR!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NL = String.fromCharCode(10); // 不在模板字符串里写 \n：多层转义会把它变成真实换行、撕开字符串字面量

// 假模型：第 1 次请求 → 返回一个 read 工具调用；第 2 次请求（带 tool 结果）→ 永不响应（模拟流静默断掉）
let calls = 0;
const hangResolvers: (() => void)[] = [];
const fakeLLM = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 120,
  async fetch(req) {
    if (!req.url.endsWith("/chat/completions")) return new Response("nf", { status: 404 });
    const body = await req.json() as any;
    calls++;
    const sse = (obj: unknown) => new Response(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: body.model, ...obj as any })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    // 第 1 次请求是 runRole 冷启动的「首条消息」回合（角色 systemPrompt 作为 user 消息）——
    // 必须让它正常结束，否则看门狗会在 runRole 内部就把会话掐掉，/prompt 拿不到会话。
    if (calls === 1) return sse({ choices: [{ index: 0, delta: { role: "assistant", content: "就绪。" }, finish_reason: "stop" }] });
    if (calls === 2) return sse({ choices: [{ index: 0, delta: { role: "assistant", content: "好的，随时可以开始。" }, finish_reason: "stop" }] }); // 热身回合（用户消息「热身」）正常结束
    if (calls === 3) {
      // 第 2 次才是被测回合：发起一个 read 工具调用 → 内核执行 → tool_execution_end → 预算应切回非工具档
      return sse({ choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "README.md" }) } }] }, finish_reason: "tool_calls" }] });
    }
    // 之后的请求：挂起直到测试结束（模拟模型流静默）
    return new Promise<Response>((resolve) => { hangResolvers.push(() => resolve(new Response("closed", { status: 499 }))); });
  },
});
const LLM_PORT = fakeLLM.port!;
let proc: ReturnType<typeof Bun.spawn> | null = null;
let log = "";
const events: any[] = []; // 内核 SSE

beforeAll(async () => {
  mkdirSync(join(ISO, "projects", "demo"), { recursive: true });
  const REPO = join(ISO, "projects", "demo", "repo");
  mkdirSync(join(REPO, "docs"), { recursive: true });
  writeFileSync(join(REPO, "README.md"), "hello\n");
  writeFileSync(join(ISO, "projects", "demo", "workspace.json"), JSON.stringify({ name: "demo", path: REPO }));
  writeFileSync(join(ISO, "current-workspace"), "demo");
  writeFileSync(join(ISO, "workflow.json"), JSON.stringify({
    picked: { role: "assistant", auto: true }, confirmed: { gate: "human" }, developing: { role: "developer", auto: false },
    done: { role: "reviewer", auto: true, gate: "review-pass" }, cased: { role: "assistant", auto: true }, testing: { role: "tester", auto: true, gate: "test-pass" }, deployed: { gate: "human" },
  }));
  const model = "fake/m1:low";
  const base = { cwd: "$repo", readOnly: true, model, systemPrompt: "你是测试角色。", tools: ["read"] };
  writeFileSync(join(ISO, "roles.json"), JSON.stringify({
    assistant: { ...base, displayName: "助手", general: true }, developer: { ...base, displayName: "开发者", readOnly: false }, reviewer: { ...base, displayName: "审查者" }, tester: { ...base, displayName: "测试者" },
  }));
  mkdirSync(AGENT_DIR, { recursive: true });
  const llm = `http://127.0.0.1:${LLM_PORT}/v1`;
  const m = { id: "m1", name: "m1", api: "openai-completions", provider: "fake", baseUrl: llm, reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 8192 };
  writeFileSync(join(AGENT_DIR, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: llm, api: "openai-completions", models: [m] } } }));
  writeFileSync(join(AGENT_DIR, "models-store.json"), JSON.stringify({ schemaVersion: 1, fake: { models: [m] } }));
  writeFileSync(join(AGENT_DIR, "auth.json"), JSON.stringify({ fake: { type: "api_key", key: "k" } }));

  log = "";
  proc = Bun.spawn([process.execPath, "run", join(import.meta.dir, "kernel.ts")], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, PI_WORKFLOWS_ROOT: ISO, TEAM_PI_AGENT_DIR: AGENT_DIR, TEAM_PI_PORT: String(PORT), TEAM_PI_UI_ROOT: join(import.meta.dir, "..", ".ekko-tmp", "no-ui"),
      TEAM_PI_WATCH_TOOL_MS: "60000", TEAM_PI_WATCH_IDLE_MS: "1500", TEAM_PI_WATCH_TICK_MS: "300" },
    stdout: "pipe", stderr: "pipe",
  });
  // Bun.spawn 的 stdout:"pipe" 是 ReadableStream（getReader），不是旧式 .read()
  const rd = (s: any) => { const t = new TextDecoder(); (async () => { try { const reader = s.getReader(); for (;;) { const { value, done } = await reader.read(); if (done) break; log += t.decode(value); } } catch (e) { log += "[log-reader] " + String(e) + NL; } })(); };
  rd(proc.stdout); rd(proc.stderr);
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/agents`)).ok) return; } catch {} await sleep(100); }
  throw new Error("kernel did not start\n" + log);
}, 60_000);

afterAll(() => { for (const r of hangResolvers) r(); proc?.kill(); fakeLLM.stop(true); }, 30_000);

describe("B2 行为：工具结束后看门狗按非工具预算判死", () => {
  test("工具调用后模型流静默 → 在 ~1.5s 非工具档触发 error+done 终态帧，而不是等 60s 工具档", async () => {
    // 订阅 SSE 收集本会话的事件
    const ac = new AbortController();
    const es = fetch(`${BASE}/events`, { signal: ac.signal }).then(async (r) => {
      const reader = r.body!.getReader(); const t = new TextDecoder();
      for (;;) { const { value, done } = await reader.read(); if (done) break; for (const line of t.decode(value).split("\n")) { if (line.startsWith("data:")) { try { events.push(JSON.parse(line.slice(5))); } catch {} } } }
    }).catch(() => {});
    await sleep(200);
    const t0 = Date.now();
    // 走工单号路径（与 exec-stage 测试同构）：c- 会话路径在 /prompt 上另有问题，不在本测试范围内
    await fetch(`${BASE}/tickets`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "IT-WD" }) });
    // 热身：让 runRole 的冷启动回合先跑完（第 1 次模型请求），会话进入可复用状态
    const warm = await fetch(`${BASE}/prompt`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "IT-WD", role: "assistant", message: "热身" }) });
    if (warm.status !== 200) throw new Error(`warm-up /prompt → ${warm.status}: ${(await warm.text()).slice(0, 300)}` + NL + log.slice(-800));
    for (let i = 0; i < 50 && calls < 2; i++) await sleep(100);
    await sleep(1000); // 等热身回合完全落定（message_end / agent_end 都到完）——两个模型请求都已返回
    events.length = 0; // 从这里开始才是被测回合的事件
    const r = await fetch(`${BASE}/prompt`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "IT-WD", role: "assistant", message: "读一下 README" }) });
    if (r.status !== 200) throw new Error(`/prompt → ${r.status}: ${(await r.text()).slice(0, 300)}` + NL + log.slice(-800));
    // 等终态帧（error + done）。修复前：工具结束后仍是 60s 工具档 → 60s 内不会触发 → 本测试超时失败
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const wd = events.find((e) => e.type === "error" && String(e.message).includes("看门狗"));
      if (wd) break;
      await sleep(200);
    }
    ac.abort();
    const wd = events.find((e) => e.type === "error" && String(e.message).includes("看门狗"));
    expect(wd).toBeDefined();
    expect(String(wd.message)).toContain("1.5 秒");          // 用的是非工具档（工具档会写「60 秒」）
    expect(events.some((e) => e.type === "tool" && e.name === "read")).toBe(true); // 确实先跑过工具
    expect(Date.now() - t0).toBeLessThan(15_000);              // 远早于 60s 工具档
    const done = events.filter((e) => e.type === "done");
    expect(done.length).toBeGreaterThanOrEqual(1);
  }, 60_000);
});

}
