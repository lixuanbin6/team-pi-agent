// exec-stage.integration.test.ts — B1 / C2 集成测试：走真实的 execStage / advance 链路
//
// 为什么要有这个测试：concurrency.test.ts 测的是测试文件里内联的一份拷贝，真身从未被覆盖。
// 这里用「隔离内核 + 本地假模型端点」让 execStage 真的跑一遍——
// 不 mock 内部函数，只把最外层的模型 HTTP 端点换成本地的。
//
// 隔离：PI_WORKFLOWS_ROOT / TEAM_PI_AGENT_DIR 指向临时目录，端口随机。不读、不写任何生产文件。
// 唯一合法入口：scripts/run-integration.sh（造隔离目录、选端口、清理）。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const ISO = process.env.PI_WORKFLOWS_ROOT ?? "";
// 未在隔离目录下运行（直接 bun test / CI 的单测阶段）：整份文件不求值——不建夹具、不起假模型、不起内核。
// 这些测试会往 PI_WORKFLOWS_ROOT 写配置并启动内核，隔离目录是它们唯一合法的运行环境。
// 显示为 skip 而不是 fail：裸跑时的退出码才能如实反映「单测是否通过」。
const ISO_OK = Boolean(ISO && ISO.includes("exec-stage-it"));
if (!ISO_OK) {
  describe.skip("exec-stage 集成（需隔离：scripts/run-integration.sh exec-stage）", () => { test("未隔离，跳过", () => {}); });
} else {

const PORT = Number(process.env.TEAM_PI_PORT);
const BASE = `http://127.0.0.1:${PORT}`;
const AGENT_DIR = process.env.TEAM_PI_AGENT_DIR!;

// ---------- 假模型端点 ----------
// 剧本按工单号选（prompt 首行是「工单 <id>（类型：…），阶段 …。」）。
// 每次命中都记进 scriptHits：测试里断言「剧本确实打到了」，剧本没命中时能被直接看到，不靠推测。
type Script = { text?: string; httpStatus?: number; delayMs?: number };
const scripts = new Map<string, Script>();
const scriptHits: { ticket: string; script: Script }[] = [];
const seenPrompts: string[] = [];

function pickTicket(content: string): string {
  // 不依赖「工单」后面那个空格：SDK 可能把它规范化成不换行空格等其他码点。只认 IT-\d+ 本身。
  // 工单号形态 IT-ERR / IT-PASS / IT-BLOCK…：字母段，不是数字段（此前写成 \d+ 导致剧本从未命中）
  return /IT-[A-Z]+/.exec(content)?.[0] ?? "";
}

const fakeLLM = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 60,
  async fetch(req) {
    if (!req.url.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
    const body = await req.json() as any;
    const messages: any[] = body.messages ?? [];
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    // SDK 对带 systemPrompt 的会话用 parts 形式 [{type:"text",text}]；对纯字符串 prompt 直接传字符串。两种都要能读。
    // 不能 JSON.stringify 数组——中文会被转成 \uXXXX，工单号正则就匹配不到了。
    const c = lastUser?.content;
    const content = typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => (typeof p?.text === "string" ? p.text : typeof p === "string" ? p : "")).join("\n") : String(c ?? "");
    seenPrompts.push(content);
    const ticket = pickTicket(content);
    // 工单号抽取不到 → 默认剧本，并留下记录（测试会用 scriptHits 发现「剧本没命中」）
    const script = scripts.get(ticket) ?? { text: "VERDICT: PASS" };
    scriptHits.push({ ticket, script });
    if (script.httpStatus) {
      // 必须带 x-should-retry:false：否则 SDK 把 5xx 当可重试错误反复重试（pi-ai provider-retry.js）
      return Response.json({ error: { message: `injected ${script.httpStatus}` } }, { status: script.httpStatus, headers: { "x-should-retry": "false" } });
    }
    if (script.delayMs) await new Promise((r) => setTimeout(r, script.delayMs)); // 慢剧本：用来拉长 execStage，探测期间内核是否仍响应
    const text = script.text ?? "";
    if (body.stream) {
      const chunks = [
        { choices: [{ index: 0, delta: { role: "assistant", content: text } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
      ];
      const sse = chunks.map((x) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: body.model, ...x })}\n\n`).join("") + "data: [DONE]\n\n";
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ id: "x", object: "chat.completion", created: 1, model: body.model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  },
});
const LLM_PORT = fakeLLM.port!;
let proc: ReturnType<typeof Bun.spawn> | null = null;
let log = "";

async function json<T = any>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<{ status: number; data: T }> {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data: any; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}

const REPO = join(ISO, "projects", "demo", "repo");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  mkdirSync(join(ISO, "projects", "demo"), { recursive: true });
  mkdirSync(join(ISO, "artifacts"), { recursive: true });
  mkdirSync(join(REPO, "docs"), { recursive: true });
  writeFileSync(join(REPO, "README.md"), "demo\n");
  const g = (...a: string[]) => Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: REPO });
  g("init", "-q"); g("add", "-A"); g("commit", "-q", "-m", "init");
  writeFileSync(join(ISO, "projects", "demo", "workspace.json"), JSON.stringify({ name: "demo", path: REPO }));
  writeFileSync(join(ISO, "current-workspace"), "demo");

  // FE 契约流转夹具：hlk-touch（type=frontend）与 hlk-be-parent（后端，缺省语义）两个项目仓
  const mkRepo = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "README.md"), "fe-fixture\n");
    const g = (...a: string[]) => Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: dir });
    g("init", "-q"); g("add", "-A"); g("commit", "-q", "-m", "init");
  };
  const TOUCH_REPO = join(ISO, "projects", "hlk-touch", "repo");
  const BE_REPO = join(ISO, "projects", "hlk-be-parent", "repo");
  mkRepo(TOUCH_REPO);
  mkRepo(BE_REPO);
  mkdirSync(join(TOUCH_REPO, "src"), { recursive: true });
  writeFileSync(join(TOUCH_REPO, "src", "api.ts"), 'const page = await api.get("/api/v1/touch/page");\n');
  writeFileSync(join(ISO, "projects", "hlk-touch", "workspace.json"), JSON.stringify({ name: "hlk-touch", type: "frontend", path: TOUCH_REPO }));
  writeFileSync(join(ISO, "projects", "hlk-be-parent", "workspace.json"), JSON.stringify({ name: "hlk-be-parent", path: BE_REPO }));

  // G-T1：契约消费端别名数据化（capabilities.json projectAliases）——前端票契约过滤依赖它，fixture 必须声明
  writeFileSync(join(ISO, "capabilities.json"), JSON.stringify({ projectAliases: { "hlk-touch": ["touch"] } }));

  writeFileSync(join(ISO, "workflow.json"), JSON.stringify({
    picked: { role: "analyst", auto: true },
    confirmed: { gate: "human" },
    developing: {
      role: "developer", auto: false,
      light: { prompt: "light档开发指令（确认范围后直接实现，不建云效任务）" },
      frontend: { role: "fe-developer", prompt: "FE-DEV-阶段指令标记：两步任务（前端工单）" },
    },
    done: { role: "reviewer", auto: true, gate: "review-pass", frontend: { prompt: "FE-REVIEW-阶段指令标记：前端工单审查" } },
    cased: { role: "analyst", auto: true, prompt: "全量Case指令（调 tencent_docs_create 建腾讯文档）", light: { prompt: "light档Case指令（跳过腾讯文档与功能卡）" } },
    testing: { role: "tester", auto: true, gate: "test-pass" },
    deployed: { gate: "human" },
  }));
  const model = "fake/m1:low";
  const base = { cwd: "$repo", readOnly: true, model, systemPrompt: "你是测试角色。", tools: ["read"] };
  writeFileSync(join(ISO, "roles.json"), JSON.stringify({
    analyst: { ...base, displayName: "分析师" },
    developer: { ...base, displayName: "开发者", readOnly: false, tools: ["read", "write"] },
    reviewer: { ...base, displayName: "审查者" },
    tester: { ...base, displayName: "测试者" },
    "fe-developer": { displayName: "前端开发者", cwd: "$repo", readOnly: false, model, systemPrompt: "你是测试前端角色。", tools: ["read", "write"] },
  }));
  // pin 智能拆票的 LLM 通道走 resolveLlmConfig 缺省链（settings.json defaultProvider/defaultModel）→ 指到假模型
  writeFileSync(join(AGENT_DIR, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1" }));

  mkdirSync(AGENT_DIR, { recursive: true });
  const llm = `http://127.0.0.1:${LLM_PORT}/v1`;
  const m = { id: "m1", name: "m1", api: "openai-completions", provider: "fake", baseUrl: llm, reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 8192 };
  writeFileSync(join(AGENT_DIR, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: llm, api: "openai-completions", models: [m] } } }));
  writeFileSync(join(AGENT_DIR, "models-store.json"), JSON.stringify({ schemaVersion: 1, fake: { models: [m] } }));
  writeFileSync(join(AGENT_DIR, "auth.json"), JSON.stringify({ fake: { type: "api_key", key: "test-key" } }));

  log = "";
  proc = Bun.spawn([process.execPath, "run", join(import.meta.dir, "kernel.ts")], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, PI_WORKFLOWS_ROOT: ISO, TEAM_PI_AGENT_DIR: AGENT_DIR, TEAM_PI_PORT: String(PORT), TEAM_PI_UI_ROOT: join(import.meta.dir, "..", ".ekko-tmp", "no-ui") },
    stdout: "pipe", stderr: "pipe",
  });
  const NL = String.fromCharCode(10); // 不在模板字符串里写 \n：多层转义会把它变成真实换行、撕开字符串字面量
  // Bun.spawn 的 stdout:"pipe" 是 ReadableStream（getReader），不是旧式 .read()
  const rd = (s: any) => { const t = new TextDecoder(); (async () => { try { const reader = s.getReader(); for (;;) { const { value, done } = await reader.read(); if (done) break; log += t.decode(value); } } catch (e) { log += "[log-reader] " + String(e) + NL; } })(); };
  rd(proc.stdout); rd(proc.stderr);
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/agents`)).ok) return; } catch {} await sleep(100); }
  throw new Error("kernel did not start in 30s\n" + log);
}, 60_000);

afterAll(() => { proc?.kill(); fakeLLM.stop(true); }, 30_000);

/** 建票并推进到 developing（picked → confirmed ⏎ → developing），然后跑一次 done 阶段的审查 */
async function ticketToDeveloping(id: string) {
  await json("/pin", { id, worktree: REPO });
  await json("/tickets", { id });
  await json("/advance", { id, to: "confirmed", confirm: true });
  await json("/advance", { id, to: "developing" });
  const st = await json<any>("/state");
  expect(st.data.tickets[id]?.stage).toBe("developing");
}
async function runReview(id: string, script: Script) {
  scripts.set(id, script);
  scriptHits.length = 0;
  const r = await json<any>("/advance", { id, to: "done" });
  if (r.status !== 200) throw new Error(`/advance → ${r.status}: ${JSON.stringify(r.data).slice(0, 300)}\n${log.slice(-1500)}`);
  if (!scriptHits.some((h) => h.ticket === id) && process.env.IT_DEBUG) {
    const dump = { id, status: r.status, data: JSON.stringify(r.data).slice(0, 600), hits: scriptHits.map((h) => h.ticket), lastPrompts: seenPrompts.slice(-3).map((x) => x.slice(0, 160)), stageNow: (await json<any>("/state")).data?.tickets?.[id]?.stage };
    console.log("[runReview MISS]", JSON.stringify(dump, null, 1));
  }
  expect(scriptHits.some((h) => h.ticket === id)).toBe(true); // 剧本确实打到了
  return { art: (r.data.artifact ?? r.data) as any, state: (await json<any>("/state")).data };
}
const PASS_WITH_EVIDENCE = "编译与测试通过。\nBUILD SUCCESS\nTests run: 12, Failures: 0, Errors: 0\nVERDICT: PASS";

describe("B1 集成：审查闸门在失败路径上必须拦住工单", () => {
  test("前置：内核已起、用的是假模型", async () => {
    const r = await json<any>("/providers");
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.data)).toContain("fake");
  });

  test("剧本 A：模型报错（HTTP 500）→ FAIL，且是 B1 新逻辑拦的；旧回复残留也不能放行", async () => {
    const id = "IT-ERR";
    await ticketToDeveloping(id);
    // 先给 reviewer 会话留一轮「旧的 PASS」——复现线上形态：同一会话键跨回合保留旧回复
    scripts.set(id, { text: PASS_WITH_EVIDENCE });
    await json("/prompt", { id, role: "reviewer", message: "先随便看看" });
    for (let i = 0; i < 60; i++) { if (scriptHits.some((h) => h.ticket === id)) break; await sleep(100); }
    await sleep(1500);
    const { art, state } = await runReview(id, { httpStatus: 500 });
    expect(art.verdict).toBe("FAIL");
    expect(String(art.reply)).toContain("未获得有效结论");
    expect(String(art.reply)).toContain("injected 500");
    expect(state.tickets[id].stage).toBe("developing");
  }, 90_000);

  test("剧本 B：空回复 → FAIL（未获得有效结论）", async () => {
    const id = "IT-EMPTY";
    await ticketToDeveloping(id);
    const { art, state } = await runReview(id, { text: "" });
    expect(art.verdict).toBe("FAIL");
    expect(String(art.reply)).toContain("未获得有效结论");
    expect(state.tickets[id].stage).toBe("developing");
  }, 90_000);

  test("剧本 C：有正文但没有 VERDICT 行 → FAIL（此前会被放行）", async () => {
    const id = "IT-NOVERDICT";
    await ticketToDeveloping(id);
    const { art, state } = await runReview(id, { text: "我看了下改动，问题不大。" });
    expect(art.verdict).toBe("FAIL");
    expect(String(art.reply)).toContain("未获得有效结论");
    expect(state.tickets[id].stage).toBe("developing");
  }, 90_000);

  test("剧本 D：明确 FAIL → FAIL，不附加「未获得有效结论」说明", async () => {
    const id = "IT-FAIL";
    await ticketToDeveloping(id);
    const { art, state } = await runReview(id, { text: "用例 3 未通过。\nVERDICT: FAIL" });
    expect(art.verdict).toBe("FAIL");
    expect(String(art.reply)).not.toContain("未获得有效结论");
    expect(state.tickets[id].stage).toBe("developing");
  }, 90_000);

  test("剧本 E：带完整证据的 PASS → 放行，工单进入 done，产物落盘", async () => {
    const id = "IT-PASS";
    await ticketToDeveloping(id);
    const { art, state } = await runReview(id, { text: PASS_WITH_EVIDENCE });
    expect(art.verdict).toBe("PASS");
    expect(state.tickets[id].stage).toBe("done");
    const ref = join(ISO, "artifacts", id, "done.md");
    expect(existsSync(ref)).toBe(true);
    expect(readFileSync(ref, "utf8")).toContain("VERDICT: PASS");
  }, 90_000);

  test("剧本 F：声称 PASS 但没有测试证据 → 机器闸降级 FAIL（原有行为保持）", async () => {
    const id = "IT-NOEVID";
    await ticketToDeveloping(id);
    const { art, state } = await runReview(id, { text: "看起来没问题。\nVERDICT: PASS" });
    expect(art.verdict).toBe("FAIL");
    expect(String(art.reply)).toContain("缺少有效测试/编译证据");
    expect(String(art.reply)).not.toContain("未获得有效结论");
    expect(state.tickets[id].stage).toBe("developing");
  }, 90_000);
});

// ---------- G3：工单规模分档（light/full）—— /pin 落 scale、done 豁免条与 cased 指令按档分流 ----------
describe("G3 集成：工单规模分档 light/full", () => {
  async function ticketToDevelopingScaled(id: string, scale?: string) {
    await json("/pin", { id, worktree: REPO, ...(scale ? { scale } : {}) });
    const st = await json<any>("/state");
    // full 为缺省语义不落盘（state.json 不留冗余，向后兼容旧票）；light 落盘
    expect(st.data.tickets[id]?.scale).toBe(scale === "full" ? undefined : scale);
    await json("/tickets", { id });
    await json("/advance", { id, to: "confirmed", confirm: true });
    await json("/advance", { id, to: "developing" });
  }
  // execStage ctx 首行固定「工单 <id>（类型：…，规模：…），阶段 <stage>。」——按 id+阶段捞最后一次的 ctx
  const lastPromptFor = (id: string, stage: string): string | undefined =>
    [...seenPrompts].reverse().find((p) => p.includes(id) && p.includes(`阶段 ${stage}`));

  test("/pin scale 非法值 → 400；合法值落盘（light 落、full 不落）", async () => {
    const bad = await json("/pin", { id: "IT-SCALEBAD", worktree: REPO, scale: "bogus" });
    expect(bad.status).toBe(400);
    await json("/pin", { id: "IT-FULL", worktree: REPO, scale: "full" });
    const st = await json<any>("/state");
    expect(st.data.tickets["IT-FULL"]?.scale).toBeUndefined();
  }, 30_000);

  test("light 票：done 审查 ctx 带 scale 标注与文档一致性豁免条；机器闸证据要求不豁免", async () => {
    const id = "IT-LIGHT";
    await ticketToDevelopingScaled(id, "light");
    const { art, state } = await runReview(id, { text: PASS_WITH_EVIDENCE });
    expect(art.verdict).toBe("PASS"); // 带证据的 PASS 照常放行——分档不放松测试/编译证据闸
    const ctx = lastPromptFor(id, "done");
    expect(ctx).toContain("规模：light");
    expect(ctx).toContain("light 档豁免");
    expect(ctx).toContain("文档一致性不作为 FAIL 判据");
    expect(ctx).toContain("测试/编译证据要求不变");
    expect(state.tickets[id].stage).toBe("done");
  }, 120_000);

  test("light 票：cased 用 light 指令（跳过腾讯文档），不含全量 tencent_docs_create 步骤", async () => {
    const id = "IT-LIGHT";
    scripts.set(id, { text: "交付 Case 正文" });
    scriptHits.length = 0;
    const r = await json<any>("/advance", { id, to: "cased" });
    expect(r.status).toBe(200);
    expect(scriptHits.some((h) => h.ticket === id)).toBe(true); // 剧本确实打到了
    const ctx = lastPromptFor(id, "cased");
    expect(ctx).toContain("跳过腾讯文档");
    expect(ctx).not.toContain("tencent_docs_create");
    const st = await json<any>("/state");
    expect(st.data.tickets[id].stage).toBe("cased");
  }, 120_000);

  test("full 票（缺省）：done ctx 无豁免条、cased 保留全量 tencent_docs_create 指令（行为不变）", async () => {
    const id = "IT-FULL";
    await ticketToDevelopingScaled(id); // 无 scale = full
    const { art } = await runReview(id, { text: PASS_WITH_EVIDENCE });
    expect(art.verdict).toBe("PASS");
    const doneCtx = lastPromptFor(id, "done");
    expect(doneCtx).toContain("规模：full");
    expect(doneCtx).not.toContain("light 档豁免");
    scripts.set(id, { text: "交付 Case 正文" });
    scriptHits.length = 0;
    await json("/advance", { id, to: "cased" });
    const casedCtx = lastPromptFor(id, "cased");
    expect(casedCtx).toContain("tencent_docs_create");
    expect(casedCtx).not.toContain("跳过腾讯文档");
  }, 120_000);

  test("非 picked 阶段改 scale 被拒（picked-only 约束，同 kind；非法值拍 400）", async () => {
    const bad = await json("/meta", { id: "IT-FULL", scale: "bogus" });
    expect(bad.status).toBe(400);
    const late = await json("/meta", { id: "IT-FULL", scale: "light" }); // 已在 cased，setTicketMeta 拒
    expect(late.status).toBeGreaterThanOrEqual(400);
    const st = await json<any>("/state");
    expect(st.data.tickets["IT-FULL"]?.scale).toBeUndefined();
  }, 30_000);
});

describe("C2 集成：execStage 期间内核不被 git 命令阻塞", () => {
  test("模型回合 + 400 个未提交改动期间，/agents 保持响应（最差 < 1.5s），改动清单被采集", async () => {
    const id = "IT-BLOCK";
    await ticketToDeveloping(id);
    // 写进工单实际绑定的 worktree：/advance 到 developing 时可能已被 ensureWorktree 换成 worktrees/<id>
    let wt = (await json<any>("/state")).data.tickets[id].worktree as string;
    // ensureWorktree 在 /advance developing 时被调用；隔离 repo 没有远端、分支名也可能不匹配，失败会被 advance 吞掉。
    // execStage 只要求 t.worktree 存在且能跑 git——这里兜底把它造成一个独立 git 仓库，与 worktree 机制解耦。
    if (!existsSync(wt)) {
      mkdirSync(wt, { recursive: true });
      writeFileSync(join(wt, "README.md"), "wt\n");
      // docs/ 目录要先被跟踪：否则 git status 对未跟踪目录只输出一行「?? docs/」，400 个文件不会逐个出现
      mkdirSync(join(wt, "docs"), { recursive: true });
      writeFileSync(join(wt, "docs", ".keep"), "");
      Bun.spawnSync(["git", "init", "-q"], { cwd: wt });
      Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"], { cwd: wt });
      Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], { cwd: wt });
    }
    mkdirSync(join(wt, "docs"), { recursive: true });
    for (let i = 0; i < 400; i++) writeFileSync(join(wt, "docs", `f${i}.md`), "x".repeat(2000));
    const latencies: number[] = [];
    let stop = false;
    const prober = (async () => { while (!stop) { const t = performance.now(); try { const r = await fetch(`${BASE}/agents`); if (!r.ok) throw new Error(String(r.status)); } catch (e) { latencies.push(99_999); } latencies.push(performance.now() - t); await sleep(20); } })();
    const { art } = await runReview(id, { text: PASS_WITH_EVIDENCE, delayMs: 1500 }); // 慢剧本把回合拉长，探测窗口 ≥ 1.5s
    stop = true; await prober;
    expect(latencies.length).toBeGreaterThan(10);           // 探测确实在回合期间跑了很多次
    const worst = Math.max(...latencies);
    // 旧实现 execSync「git status」「git diff」期间请求整段排队（各 10s 超时）；异步后应远小于 1s
    expect(worst).toBeLessThan(1500);
    expect(art.changes?.length).toBeGreaterThan(0);
    expect(art.changes!.length).toBeLessThanOrEqual(200);   // 上限 200
    expect(art.changesTruncated).toBe(true);
  }, 90_000);
});

describe("A3 集成：allowedRootsFor 推导", () => {
  test("projects/<ws>/workspace.json → 同级 repo；agents/<名>/ → 同级 repo；空输入不抛", async () => {
    const { allowedRootsFor } = await import("./channels/config");
    expect(allowedRootsFor("/wf", "/wf/projects/demo/workspace.json")).toEqual([join("/wf/projects/demo", "repo")]);
    expect(allowedRootsFor("/wf", "/wf/agents/ops/workspace.json")).toEqual([join("/wf/agents/ops", "repo")]);
    expect(Array.isArray(allowedRootsFor("", ""))).toBe(true);
  });
});

describe("D5 集成：请求 id 贯穿整条链路（HTTP 入口 → 模型/工具帧 → done → 响应头）", () => {
  // 读 SSE：收集指定会话 key 的帧，直到条件满足或超时
  async function collect(key: string, until: (frames: any[]) => boolean, ms = 20_000): Promise<any[]> {
    const ac = new AbortController();
    const got: any[] = [];
    const pump = fetch(`${BASE}/events`, { signal: ac.signal }).then(async (r) => {
      const reader = r.body!.getReader(); const t = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        for (const line of t.decode(value).split("\n")) {
          if (!line.startsWith("data:")) continue;
          try { const ev = JSON.parse(line.slice(5)); if (ev.key === key) got.push(ev); } catch { /* ignore */ }
        }
        if (until(got)) break;
      }
    }).catch(() => {});
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !until(got)) await sleep(50);
    ac.abort(); await pump;
    return got;
  }

  test("客户端自带 x-request-id：响应头回传同值；该请求产生的模型帧/done 帧都带同一个 rid", async () => {
    const id = "IT-RID";
    await json(`/tickets`, { id }, "POST");
    const key = `${id}:reviewer`;
    const framesP = collect(key, (fs) => fs.some((f) => f.type === "done"));
    await sleep(150); // 先把 SSE 订阅挂上，再发请求
    const r = await fetch(`${BASE}/prompt`, { method: "POST", headers: { "content-type": "application/json", "x-request-id": "trace-from-client-01" }, body: JSON.stringify({ id, role: "reviewer", message: "你好 rid" }) });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-request-id")).toBe("trace-from-client-01"); // 入口：回传
    const frames = await framesP;
    expect(frames.length).toBeGreaterThan(0);
    const done = frames.filter((f) => f.type === "done");
    expect(done.length).toBeGreaterThan(0);
    // 关键断言：done 帧由 agent.ts 深处经 pi 的 session.subscribe 回调发出——它必须仍然在请求上下文里。
    // 如果 pi 的回调丢了 AsyncLocalStorage 上下文，这一行会失败，说明 rid 只能覆盖路由层直接发的帧。
    expect(done.every((f) => f.rid === "trace-from-client-01")).toBe(true);
    const typed = frames.filter((f) => ["model", "tool", "done", "turn", "queue-start", "error"].includes(f.type));
    expect(typed.length).toBeGreaterThan(0);
    expect(typed.every((f: any) => f.rid === "trace-from-client-01")).toBe(true);
  }, 60_000);

  test("不带 id 的请求：服务端生成 r<序号>-<随机> 并回传；两个并发请求各自的帧不会串", async () => {
    const a = "IT-RIDA", b = "IT-RIDB";
    await json(`/tickets`, { id: a }, "POST");
    await json(`/tickets`, { id: b }, "POST");
    const ka = `${a}:reviewer`, kb = `${b}:reviewer`;
    const fa = collect(ka, (fs) => fs.some((f) => f.type === "done"));
    const fb = collect(kb, (fs) => fs.some((f) => f.type === "done"));
    await sleep(150);
    const [ra, rb] = await Promise.all([
      fetch(`${BASE}/prompt`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: a, role: "reviewer", message: "A" }) }),
      fetch(`${BASE}/prompt`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: b, role: "reviewer", message: "B" }) }),
    ]);
    expect(ra.status).toBe(200); expect(rb.status).toBe(200);
    const ida = ra.headers.get("x-request-id")!, idb = rb.headers.get("x-request-id")!;
    expect(ida).toMatch(/^r\d+-[a-z0-9]{4}$/);
    expect(idb).toMatch(/^r\d+-[a-z0-9]{4}$/);
    expect(ida).not.toBe(idb);
    const [ga, gb] = await Promise.all([fa, fb]);
    expect(ga.filter((f) => f.type === "done").every((f) => f.rid === ida)).toBe(true);
    expect(gb.filter((f) => f.type === "done").every((f) => f.rid === idb)).toBe(true);
    expect(ga.some((f) => f.rid === idb)).toBe(false); // 没有串到对方
    expect(gb.some((f) => f.rid === ida)).toBe(false);
  }, 60_000);

  test("404 也带 id；台账里的 rid 与帧一致", async () => {
    const plain = await fetch(`${BASE}/agents`);
    expect(plain.status).toBe(200);
    expect(plain.headers.get("x-request-id")).toMatch(/^r\d+-[a-z0-9]{4}$/); // 不带 id 的普通 GET：服务端生成并回传
    const nf = await fetch(`${BASE}/no-such-route-rid`);
    expect(nf.status).toBe(404);
    expect(nf.headers.get("x-request-id")).toMatch(/^r\d+-[a-z0-9]{4}$/);
    // 超长（无换行，发得出去）的客户端 id：不回显原文，改用服务端 id
    const tooLong = await fetch(`${BASE}/agents`, { headers: { "x-request-id": "x".repeat(80) } });
    expect(tooLong.headers.get("x-request-id")).toMatch(/^r\d+-[a-z0-9]{4}$/);
    const id = "IT-RIDC";
    await json(`/tickets`, { id }, "POST");
    const key = `${id}:reviewer`;
    const framesP = collect(key, (fs) => fs.some((f) => f.type === "done"));
    await sleep(150);
    const r = await fetch(`${BASE}/prompt`, { method: "POST", headers: { "content-type": "application/json", "x-request-id": "trace-ledger-01" }, body: JSON.stringify({ id, role: "reviewer", message: "台账" }) });
    const rid = r.headers.get("x-request-id")!;
    const frames = await framesP;
    expect(frames.some((f) => f.type === "done" && f.rid === rid)).toBe(true);
    // 台账（隔离目录下的 events/*.jsonl）里能按同一个 rid 查到这条 done
    const evDir = join(ISO, "events");
    const lines = readdirSync(evDir).filter((f) => f.endsWith(".jsonl")).flatMap((f) => readFileSync(join(evDir, f), "utf8").split("\n")).filter(Boolean).map((l) => JSON.parse(l));
    const mine = lines.filter((l) => l.rid === rid);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.some((l) => l.type === "done" && l.key === key)).toBe(true);
  }, 60_000);
});

describe("风险票修复循环：定性字段结构化 + done→developing 自动注入修码指令", () => {
  test("execStage 落产物时解析 CLASSIFICATION 写入 artifact.classification（不再依赖看板全文搜索）", async () => {
    const id = "IT-CLS";
    await ticketToDeveloping(id);
    const { art, state } = await runReview(id, { text: "审查通过，报告如下。\n\nCLASSIFICATION: CODE\n谓词问题两处，建议回修。" });
    // execStage 把剧本文本写进 done 产物 ref 文件，finishArtifact 解析全文 → 结构化字段
    expect(state.tickets[id].artifacts.done.classification).toBe("CODE");
    expect(art.classification).toBe("CODE");
  });

  test("定性回修：risk 票 done→developing 回退后，修码指令已入队 developer 且落 WAL（不再靠人手动发第一条）", async () => {
    const id = "IT-FIX";
    await ticketToDeveloping(id);
    // kind 不走 /meta 改：它只允许在 picked 阶段设置（此处已是 developing，/meta 必 400）；
    // 下面直写 state.json 时一并登记 kind="risk"，与被测分支读到的口径一致。

    // 前置条件：developing 产物（ref 报告文件 + state 登记）。risk 票 developing 在 fixture 里 auto:false，
    // 没有机器阶段替它落产物——直接造前置条件，被测的是 advance 回退分支的注入行为。
    // ref 文件名用 finishArtifact 的真实约定（<stage>.md），不是假定文件名。
    const reportPath = join(ISO, "artifacts", id, "developing.md");
    const st0 = JSON.parse(readFileSync(join(ISO, "state.json"), "utf8"));
    st0.tickets[id].artifacts ??= {};
    st0.tickets[id].artifacts.developing = { at: new Date().toISOString(), reply: "四步诊断完成。CLASSIFICATION: BOTH（索引 + 谓词）。修复清单见报告。", ref: reportPath };
    st0.tickets[id].kind = "risk";
    writeFileSync(join(ISO, "state.json"), JSON.stringify(st0));
    mkdirSync(join(ISO, "artifacts", id), { recursive: true });
    writeFileSync(reportPath, "## ④ 定性\n\n**CLASSIFICATION: BOTH**（索引为主），修复清单：1) 加索引 2) 改谓词。");

    // 推进 done：fixture 无 risk 节 → 走通用 reviewer 机器闸（auto:true，gate=review-pass）
    scripts.set(id, { text: "VERDICT: PASS" });
    const rd = await json<any>("/advance", { id, to: "done" });
    expect(rd.status).toBe(200);
    expect((await json<any>("/state")).data.tickets[id].stage).toBe("done");

    // 被测路径：定性确认回 developing（PREV 回退分支）→ queueFixLoopPrompt 入队
    const rr = await json<any>("/advance", { id, to: "developing" });
    expect(rr.status).toBe(200);
    expect((await json<any>("/state")).data.tickets[id].fixLoop).toBe(true);

    // 注入断言：advance 同步入队 → 路由层对空闲会话立即 drainQueue → prompt 打到假 LLM。
    // 不断言 WAL 文件存在：投递成功时 WAL 会被 walRemove 清掉，「文件存在」在成功路径上必然为假。
    // 稳定证据 = 假 LLM 收到的 prompt（seenPrompts），轮询最多 5 秒。
    let injected = seenPrompts.find((x) => x.includes("【自动注入】工单 IT-FIX"));
    for (let i = 0; i < 25 && !injected; i++) { await sleep(200); injected = seenPrompts.find((x) => x.includes("【自动注入】工单 IT-FIX")); }
    expect(injected).toBeDefined();
    expect(injected).toContain("定性结论：BOTH");
    expect(injected).toContain("hotfix/<修复要点英文>_lixb");
    // 报告路径引用优先于内联摘要：断言注入文里带着 ref 真实路径（而非退化为内联摘要）
    expect(injected).toContain(reportPath);
  }, 60_000);
});


// ---------- FE 契约流转（PLAN-FE-BE-WORKFLOW P2/P3）：定向注入 / contractStale / 一致性附录 / pin 拆票 / 部署提醒 ----------
// 星型结构：IT-FEB（后端契约锚，hlk-be-parent）← related → IT-FET / IT-FEC（前端消费票，hlk-touch）
describe("FE 契约流转：定向注入 / contractStale / 一致性附录 / pin 拆票 / 部署提醒", () => {
  const TOUCH_REPO = join(ISO, "projects", "hlk-touch", "repo");
  const BE_REPO = join(ISO, "projects", "hlk-be-parent", "repo");
  const idBE = "IT-FEB";
  const contractMd = (consumers: string, extra = "") =>
    `# IT-FEB API 设计\n\n## API 契约\n\n### GET /api/v1/touch/page\n- consumers: ${consumers}\n- 说明: 管理端分页\n\n### GET /api/v1/touch/save\n- consumers: touch\n${extra}\n### POST /api/v1/mini/submit\n- consumers: mini-program\n`;
  const wtOf = async (id: string): Promise<string> => (await json<any>("/state")).data.tickets[id].worktree as string;
  // 等假模型收到含指定内容的 prompt（/prompt 异步返回，靠轮询对齐）
  const waitPrompt = async (needle: string, tries = 80): Promise<string | undefined> => {
    for (let i = 0; i < tries; i++) {
      const hit = [...seenPrompts].reverse().find((p) => p.includes(needle));
      if (hit) return hit;
      await sleep(120);
    }
    return undefined;
  };
  // 收集事件流里指定 key 的帧直到条件满足（逃生口作废通知等异步事件的对齐用）
  const collectEvents = async (key: string, until: (fs: any[]) => boolean, ms = 15_000): Promise<any[]> => {
    const ac = new AbortController();
    const got: any[] = [];
    const pump = fetch(`${BASE}/events`, { signal: ac.signal }).then(async (r) => {
      const reader = r.body!.getReader(); const t = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        for (const line of t.decode(value).split("\n")) {
          if (!line.startsWith("data:")) continue;
          try { const ev = JSON.parse(line.slice(5)); if (ev.key === key) got.push(ev); } catch { /* ignore */ }
        }
        if (until(got)) break;
      }
    }).catch(() => {});
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !until(got)) await sleep(50);
    ac.abort(); await pump;
    return got;
  };

  test("P2 定向契约注入：/prompt 默认角色落 fe-developer，首条消息带按本端过滤的契约段", async () => {
    await json("/pin", { id: idBE, worktree: BE_REPO, project: "hlk-be-parent" });
    await json("/pin", { id: "IT-FET", worktree: TOUCH_REPO, project: "hlk-touch" });
    await json("/meta", { id: "IT-FET", related: [idBE] });
    // 推进两端到 developing（非自动阶段：stage 直迁，不经 execStage）
    await json("/advance", { id: idBE, to: "confirmed", confirm: true });
    await json("/advance", { id: idBE, to: "developing" });
    await json("/advance", { id: "IT-FET", to: "confirmed", confirm: true });
    await json("/advance", { id: "IT-FET", to: "developing" });
    // 契约落锚（写进实际 worktree——ensureWorktree 可能已切目录）
    const wt = await wtOf(idBE);
    mkdirSync(join(wt, "docs", "v99", "演示功能"), { recursive: true });
    writeFileSync(join(wt, "docs", "v99", "演示功能", "03-API设计.md"), contractMd("touch"));

    const r = await json("/prompt", { id: "IT-FET", message: "开工" }); // 不带 role：默认角色按 project.type 分流
    expect(r.status).toBe(200);
    const prompt = await waitPrompt("契约来源：后端票 IT-FEB");
    expect(prompt, "前端首条消息应注入过滤后契约段").toBeTruthy();
    // 默认角色 = fe-developer（frontend 覆盖节）：runRole 首条消息带角色系统提示，与 /prompt 注入是两条请求
    expect(seenPrompts.some((p) => p.includes("你是测试前端角色。"))).toBe(true);
    expect(prompt!).toContain("当前工单：IT-FET");        // 工单身份注入照常
    expect(prompt!).toContain("### GET /api/v1/touch/page");  // 本端端点在
    expect(prompt!).toContain("### GET /api/v1/touch/save");
    expect(prompt!).not.toContain("/api/v1/mini/submit");     // 他端端点被过滤
  }, 120_000);

  test("P2 pin 智能拆票：describe → suggestOnly 建议；confirm → 批量建票 + 星型 related；缺 id 400", async () => {
    scripts.set("IT-SUGGEST", { text: JSON.stringify({ type: "fullstack", backend: { id: null, project: "hlk-be-parent", alias: "契约锚" }, frontends: [{ id: null, project: "hlk-touch", alias: "管理端页面" }], reason: "前后端都涉及" }) });
    const sug = await json<any>("/pin", { describe: "需求 IT-SUGGEST：积分导出，管理端与小程序都要改" });
    expect(sug.status).toBe(200);
    expect(sug.data.suggestOnly).toBe(true);
    expect(sug.data.suggestion.backend.project).toBe("hlk-be-parent");
    expect(sug.data.suggestion.frontends[0].project).toBe("hlk-touch");

    const bad = await json("/pin", { confirm: true, suggestion: { type: "backend", backend: { id: "", project: "hlk-be-parent" }, frontends: [] } });
    expect(bad.status).toBe(400); // 云效子项号未回填（缺 id）→ 拒绝建票
    const c = await json<any>("/pin", {
      confirm: true,
      suggestion: { type: "fullstack", backend: { id: "IT-PINB", project: "hlk-be-parent", alias: "锚" }, frontends: [{ id: "IT-PINX", project: "hlk-touch" }, { id: "IT-PINY", project: "hlk-touch" }] },
    });
    expect(c.status).toBe(200);
    expect(c.data.created).toEqual(["IT-PINB", "IT-PINX", "IT-PINY"]);
    expect(c.data.anchor).toBe("IT-PINB");
    const st = (await json<any>("/state")).data;
    expect(st.tickets["IT-PINB"].related.sort()).toEqual(["IT-PINX", "IT-PINY"]); // 锚回链全部消费端
    expect(st.tickets["IT-PINX"].related).toEqual(["IT-PINB"]); // 前端只指向锚（星型）
    expect(st.tickets["IT-PINY"].related).toEqual(["IT-PINB"]);
    expect(st.tickets["IT-PINX"].project).toBe("hlk-touch");
  }, 60_000);

  test("P3 contractStale：后端契约段变更 → related 前端票打标；前端回炉 developing 清标", async () => {
    // 第一次 done：落契约指纹基线（首次不打标）
    scripts.set(idBE, { text: PASS_WITH_EVIDENCE });
    const r1 = await json("/advance", { id: idBE, to: "done" });
    expect(r1.status).toBe(200);
    let st = (await json<any>("/state")).data;
    expect(st.tickets[idBE].contractDigest).toBeTruthy();
    expect(st.tickets["IT-FET"].contractStale).toBeUndefined();
    // 契约真变更（consumers 扩了 mini-program）→ 第二次 done 触发打标
    writeFileSync(join(st.tickets[idBE].worktree, "docs", "v99", "演示功能", "03-API设计.md"), contractMd("touch, mini-program"));
    await json("/advance", { id: idBE, to: "developing" }); // 回退（PREV）
    const r2 = await json("/advance", { id: idBE, to: "done" });
    expect(r2.status).toBe(200);
    st = (await json<any>("/state")).data;
    expect(st.tickets["IT-FET"].contractStale).toBe(true);
    // 前端回炉 developing = 人工确认对齐 → 清标
    await json("/advance", { id: "IT-FET", to: "confirmed" });
    await json("/advance", { id: "IT-FET", to: "developing" });
    st = (await json<any>("/state")).data;
    expect(st.tickets["IT-FET"].contractStale).toBeUndefined();
  }, 120_000);

  test("P3 硬机器闸：契约外调用 done 判 FAIL 带依据；逃生口 contractWaiver 后放行；无构建证据仍 FAIL", async () => {
    const idC = "IT-FEC";
    await json("/pin", { id: idC, worktree: TOUCH_REPO, project: "hlk-touch" });
    await json("/meta", { id: idC, related: [idBE] });
    await json("/advance", { id: idC, to: "confirmed", confirm: true });
    await json("/advance", { id: idC, to: "developing" });
    // 在实际 worktree 造已跟踪文件的未提交改动：一个契约内调用 + 一个契约外调用（在第 2 行，硬闸依据要落到 file:line）
    const wt = await wtOf(idC);
    const apiFile = join(wt, "src", "api.ts");
    if (!existsSync(apiFile)) { mkdirSync(join(wt, "src"), { recursive: true }); writeFileSync(apiFile, 'const page = await api.get("/api/v1/touch/page");\n'); Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"], { cwd: wt }); Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "api baseline"], { cwd: wt }); }
    writeFileSync(apiFile, 'const page = await api.get("/api/v1/touch/page");\nconst rogue = await api.post("/api/v1/not-in-contract/do");\n');

    // 有构建证据的 PASS + 契约外调用 → 硬闸改写 FAIL，产物带逐条依据；工单停在 developing
    scripts.set(idC, { text: "前端构建与 lint 均过。\nbuilt in 3.2s\nVERDICT: PASS" });
    const fail = await json<any>("/advance", { id: idC, to: "done" });
    expect(fail.status).toBe(200);
    let st = (await json<any>("/state")).data;
    expect(st.tickets[idC].stage).toBe("developing"); // 硬闸 FAIL 不前移
    expect(fail.data.artifact.verdict).toBe("FAIL");
    const doneMd = readFileSync(join(ISO, "artifacts", idC, "done.md"), "utf8");
    expect(doneMd).toContain("契约一致性硬闸");
    expect(doneMd).toContain(`契约锚 ${idBE}`);
    expect(doneMd).toContain("/api/v1/not-in-contract/do");
    expect(doneMd).toContain("src/api.ts:2");           // 调用出处（文件:行）
    expect(doneMd).toContain("GET /api/v1/touch/page"); // 契约里最接近的端点
    expect(doneMd).toContain("[机器闸]");

    // 逃生口：/meta 补 contractWaiver 确认标记（有意新增端点、等后端补契约）→ 重推 done 放行；确认人/时间落盘 + 审计可查
    const wv = await json("/meta", { id: idC, contractWaiver: true });
    expect(wv.status).toBe(200);
    st = (await json<any>("/state")).data;
    expect(st.tickets[idC].contractWaiver).toBe(true);
    expect(st.tickets[idC].contractWaiverBy).toBeTruthy();  // 可追责：确认人落盘
    expect(st.tickets[idC].contractWaiverAt).toBeTruthy();  // 可追责：确认时间落盘
    const auditLog = readFileSync(join(ISO, "audit.log"), "utf8"); // 内核进程 PI_WORKFLOWS_ROOT=ISO（见 beforeAll spawn env），AUDIT_FILE=WF_ROOT/audit.log
    expect(auditLog).toContain(`"object":"${idC}"`);
    expect(auditLog).toContain("contractWaiver=true");       // 审计台账留痕
    const ok = await json<any>("/advance", { id: idC, to: "done" });
    expect(ok.status).toBe(200);
    st = (await json<any>("/state")).data;
    expect(st.tickets[idC].stage).toBe("done");
    expect(ok.data.artifact.verdict).toBe("PASS");
    const doneMd2 = readFileSync(join(ISO, "artifacts", idC, "done.md"), "utf8");
    expect(doneMd2).toContain("contractWaiver");
    expect(doneMd2).toContain("/api/v1/not-in-contract/do"); // 附录仍列出，供 reviewer 复核跟进

    // 回炉 developing：逃生口作废但不静默撕毁人工决定——发 contract-waiver-voided 通知（事件流可查）。
    // 清标/作废逻辑在 advance 的 confirmed→developing 正向段（同 contractStale 既有机制），从 done 走 done→developing（回退）→confirmed（回退）→developing（正向）
    const voidedP = collectEvents(`${idC}:system`, (fs: any[]) => fs.some((f) => f.action === "contract-waiver-voided"));
    await sleep(150);
    await json("/advance", { id: idC, to: "developing" });  // done → developing 回退
    await json("/advance", { id: idC, to: "confirmed" });   // developing → confirmed 回退
    await json("/advance", { id: idC, to: "developing" });  // confirmed → developing 正向（触发清除 + 作废通知）
    const voided = await voidedP;
    expect(voided.some((f) => f.action === "contract-waiver-voided")).toBe(true);
    st = (await json<any>("/state")).data;
    expect(st.tickets[idC].stage).toBe("developing");
    expect(st.tickets[idC].contractWaiver).toBeUndefined(); // 标记已作废清除
    // ctx 带前端审查指令（done.frontend 覆盖节）与 FE-REVIEW 标记
    const doneCtx = [...seenPrompts].reverse().find((p) => p.includes(idC) && p.includes("阶段 done"));
    expect(doneCtx).toContain("FE-REVIEW-阶段指令标记");

    // 声称 PASS 但无构建证据 → 前端机器闸降级 FAIL（原有行为保持）
    const idD = "IT-FED";
    await json("/pin", { id: idD, worktree: TOUCH_REPO, project: "hlk-touch" });
    await json("/meta", { id: idD, related: [idBE] });
    await json("/advance", { id: idD, to: "confirmed", confirm: true });
    await json("/advance", { id: idD, to: "developing" });
    scripts.set(idD, { text: "目测没问题。\nVERDICT: PASS" });
    const ev = await json<any>("/advance", { id: idD, to: "done" });
    expect(ev.data.artifact.verdict).toBe("FAIL");
    expect(String(ev.data.artifact.reply)).toContain("缺少前端构建证据");
    st = (await json<any>("/state")).data;
    expect(st.tickets[idD].stage).toBe("developing"); // 判 FAIL 不前移
  }, 120_000);

  test("P3 部署就绪提醒：deployed 闸确认响应附 related[] 组状态汇总", async () => {
    await json("/advance", { id: idBE, to: "cased" }); // done 已在上一用例推回 done；auto cased
    scripts.set(idBE, { text: "Tests run: 3, Failures: 0\nVERDICT: PASS" });
    await json("/advance", { id: idBE, to: "testing" });
    const dep = await json<any>("/advance", { id: idBE, to: "deployed", confirm: true });
    expect(dep.status).toBe(200);
    const summary = dep.data.relatedSummary as { id: string; stage: string; contractStale?: boolean }[];
    expect(Array.isArray(summary)).toBe(true);
    const fe = summary.find((x) => x.id === "IT-FET");
    expect(fe).toBeTruthy();
    expect(fe!.stage).toBe("developing");
    expect(summary.some((x) => x.id === "IT-FEC")).toBe(true);
  }, 120_000);
});
}
