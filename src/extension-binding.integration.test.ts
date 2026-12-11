// extension-binding.integration.test.ts — PC-1 任务 4.1：SDK 无界面会话的扩展绑定可行性验证（docs/PLAN-PLUGIN-CAPABILITY.md）
//
// 背景：内核经 runRole → DefaultResourceLoader(noExtensions:true) → createAgentSession 建无界面会话，
// SDK 只在 TUI/RPC 模式做「扩展绑定」（AgentSession.bindExtensions，agent-session.js ~2795 行），
// 内核从不调用 → ctx.ui 是 noOpUIContext、session_start 不触发。本测试验证（并保留为回归）：
//   0. 对照：未绑定时 session_start 不触发、工具照常在场（现状哑通道）
//   1. 建会话后手动调用 session.bindExtensions({ uiContext, mode:"rpc" }) —— session_start 事件触发
//   2. 扩展内 ctx.ui.notify / ctx.ui.setStatus 到达宿主传入的 uiContext 实现（原始录制实现，证明通道可行）
//   3. kernel 通道（src/core/extension-ui.ts，任务 4.2）：notify/setStatus 发 SSE 总线帧、
//      confirm/select 转提问卡（pendingAsks 表）并等答案落定
//
// 所用 SDK 接口（pi-coding-agent 1.8）：AgentSession.bindExtensions(ExtensionBindings)——d.ts 公开声明，
// 字段 uiContext / mode("tui"|"rpc"|"json"|"print") / commandContextActions / abortHandler / shutdownHandler / onError。
// ⚠️ SDK 升级需回归（0.84→1.8 曾大改绑定路径；PC-1 #3 将把本文件挂进 verify.sh 冒烟）。
//
// 隔离：PI_WORKFLOWS_ROOT / TEAM_PI_AGENT_DIR 指向临时目录。不读、不写任何生产文件。
// 唯一合法入口：scripts/run-integration.sh ext-bind
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { bindSessionExtensions, pluginStatusOf, listExtensionCommands, runExtensionCommand, buildExtensionUIContext } from "./core/extension-ui";
import { setActiveSeq, deleteActiveSeq } from "./core/history";
import { subscribe } from "./core/bus";
import { pendingAsks } from "./core/ask-gate";

const ISO = process.env.PI_WORKFLOWS_ROOT ?? "";
const ISO_OK = Boolean(ISO && ISO.includes("ext-bind-it"));
if (!ISO_OK) {
  describe.skip("extension-binding 集成（需隔离：scripts/run-integration.sh ext-bind）", () => { test("未隔离，跳过", () => {}); });
} else {

const AGENT_DIR = process.env.TEAM_PI_AGENT_DIR!;
const REPO = ISO; // 隔离根当 cwd
const KEY = "IT-BIND:developer"; // 测试会话 key（SSE 帧归并用）
const PI_PKG = join(import.meta.dir, "..", "node_modules", "@earendil-works", "pi-coding-agent");
// PC-1 4.4：官方示例两个（verify.sh extension-bind 冒烟的数据面）
const OFFICIAL_NOTIFY = join(PI_PKG, "examples", "extensions", "notify.ts");
const OFFICIAL_FOOTER = join(PI_PKG, "examples", "extensions", "custom-footer.ts");

// ---------- 假模型端点（notify 用例要真跑一个模型回合才能触发 agent_settled；其余用例不调模型） ----------
const fakeLLM = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 60,
  async fetch(req) {
    const pathname = new URL(req.url).pathname;
    if (!pathname.endsWith("/chat/completions")) return new Response("nf", { status: 404 });
    const body = await req.json().catch(() => ({})) as any;
    // pi 默认流式（stream:true）——同 exec-stage 假端点：流式请求回 SSE，否则回 JSON（body 只能读一次，勿重复 req.json()）
    if (Boolean(body?.stream)) {
      const sse = [
        { choices: [{ index: 0, delta: { role: "assistant", content: "done" } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
      ].map((x) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m1", ...x })}\n\n`).join("") + "data: [DONE]\n\n";
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ id: "x", object: "chat.completion", created: 1, model: "m1", choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  },
});
const LLM_URL = `http://127.0.0.1:${fakeLLM.port}/v1`;

// ---------- 假模型配置（建会话即够；probe 用例不发请求，notify 用例打本地假端点） ----------
mkdirSync(AGENT_DIR, { recursive: true });
const m = { id: "m1", name: "m1", api: "openai-completions", provider: "fake", baseUrl: LLM_URL, reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 8192 };
writeFileSync(join(AGENT_DIR, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: LLM_URL, api: "openai-completions", models: [m] } } }));
writeFileSync(join(AGENT_DIR, "models-store.json"), JSON.stringify({ schemaVersion: 1, fake: { models: [m] } }));
writeFileSync(join(AGENT_DIR, "auth.json"), JSON.stringify({ fake: { type: "api_key", key: "k" } }));
// 关闭 pi 1.8 cache warming：建会话空闲后 SDK 会自动发预热请求（系统提示为内容），产生回合事件并收尾，
// 与路由测试的看门狗断言竞争（syncCompactionOverrides 只增改 compaction 键，不会覆盖这里）
writeFileSync(join(AGENT_DIR, "settings.json"), JSON.stringify({ cacheWarming: "off" }));
const modelRuntime = await ModelRuntime.create({ authPath: join(AGENT_DIR, "auth.json"), modelsPath: join(AGENT_DIR, "models.json"), modelsStorePath: join(AGENT_DIR, "models-store.json") }); // 默认 refresh：本地构建 auth/模型快照（不打网络），notify 用例的 prompt 才能过 _validateModelAndAuth
const settingsManager = SettingsManager.create(REPO, AGENT_DIR);

// ---------- 测试扩展（写进隔离目录，经 additionalExtensionPaths 加载，与 agent.ts 同构） ----------
// probeA：session_start 触发计数 + ctx.ui.notify / setStatus 各一（结果记 globalThis 供断言；
// setStatus 带 ANSI 色码，模拟 pi-token-speed 的真实形态："<esc>[…m255.7 tok/s<esc>[0m"）
const ESC = JSON.stringify("\u001b[38;2;0;200;0m");
const ESC_END = JSON.stringify("\u001b[0m");
const probeAPath = join(ISO, "probe-a.ts");
writeFileSync(probeAPath, `
const g = globalThis as any;
export default function (pi: any) {
  pi.on("session_start", async (_e: any, ctx: any) => {
    const rec = g.__extBindA;
    rec.sessionStart++;
    rec.mode = ctx.mode;
    rec.hasUI = ctx.hasUI;
    ctx.ui.notify("hello-from-probe", "info");
    ctx.ui.setStatus("tokenSpeed", ${ESC} + "255.7 tok/s" + ${ESC_END});
  });
}
`);
// probeB：ctx.ui.confirm / ctx.ui.select —— 验证提问卡通道往返（答案经 pendingAsks.resolve 注入）
const probeBPath = join(ISO, "probe-b.ts");
writeFileSync(probeBPath, `
const g = globalThis as any;
export default function (pi: any) {
  pi.on("session_start", async (_e: any, ctx: any) => {
    const rec = g.__extBindB;
    rec.confirm = await ctx.ui.confirm("删除确认", "确认删除 test.txt 吗？");
    rec.select = await ctx.ui.select("选一个", ["甲", "乙"]);
  });
}
`);
const resetGlobals = () => {
  (globalThis as any).__extBindA = { sessionStart: 0, mode: "", hasUI: null as boolean | null };
  (globalThis as any).__extBindB = { confirm: null as boolean | null, select: null as string | null };
};

// ---------- 建会话（与 agent.ts runRole 同构：noExtensions + additionalExtensionPaths） ----------
async function makeSession(paths: string[] = [probeAPath, probeBPath]) {
  const loader = new DefaultResourceLoader({
    cwd: REPO, agentDir: AGENT_DIR, settingsManager,
    noExtensions: true,
    additionalExtensionPaths: paths,
    noSkills: true, noContextFiles: true,
  });
  await loader.reload();
  const sm = SessionManager.create(REPO, join(AGENT_DIR, "sessions-it"));
  const { session } = await createAgentSession({ cwd: REPO, tools: ["read"], modelRuntime, resourceLoader: loader, sessionManager: sm, settingsManager });
  const frames: any[] = [];
  const off = subscribe((data) => { try { frames.push(JSON.parse(String(data).replace(/^data: /, "").trim())); } catch { /* 非 JSON 帧忽略 */ } });
  return { session, frames, off };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await sleep(20); }
}

// 未绑定前的对照：session_start 不触发（现状哑通道的证据链）
test("未绑定时 session_start 不触发（对照：现状 noOpUIContext / 哑生命周期）", async () => {
  resetGlobals();
  const { session, off } = await makeSession();
  await sleep(300); // 若 SDK 自己会发 session_start，这里早就到了
  expect((globalThis as any).__extBindA.sessionStart).toBe(0);
  // 工具照常在场（绑定只加界面通道，不动工具面——任务 4.2 的「现有工具行为不变」）
  expect(session.getActiveToolNames()).toContain("read");
  off();
});

// ---------- 4.1 核心验证：bindExtensions({ uiContext, mode:"rpc" }) ----------
test("bindExtensions 后 session_start 触发，notify/setStatus 到达宿主 uiContext（4.1 结论=可行）", async () => {
  resetGlobals();
  const { session, off } = await makeSession();
  const rec = { notify: [] as any[], status: [] as any[] };
  await session.bindExtensions({
    uiContext: {
      notify: (message: string, type?: string) => rec.notify.push([message, type]),
      setStatus: (k: string, text?: string) => rec.status.push([k, text]),
      // 探测扩展用不到其余成员；wrapUIPromptContext 是惰性包装，缺失成员不会被访问
      select: async () => undefined, confirm: async () => false, input: async () => undefined, editor: async () => undefined, custom: async () => undefined,
    } as any,
    mode: "rpc",
  });
  const a = (globalThis as any).__extBindA;
  expect(a.sessionStart).toBe(1);               // 生命周期事件到达插件
  expect(a.mode).toBe("rpc");                   // ctx.mode 按传入 mode 生效
  expect(a.hasUI).toBe(true);                   // hasUI 从 false（noOp）变 true
  expect(rec.notify).toContainEqual(["hello-from-probe", "info"]);                          // notify 到达
  expect(rec.status.some(([k, v]: any) => k === "tokenSpeed" && String(v).includes("255.7 tok/s"))).toBe(true); // setStatus 到达
  off();
});

// ---------- 4.2 kernel 通道端到端：notify/setStatus 发总线帧，confirm/select 转提问卡 ----------
test("extension-ui 通道：notify→plugin-notify 帧、setStatus→plugin-status 帧+状态行、confirm/select→提问卡往返", async () => {
  resetGlobals();
  const { session, frames, off } = await makeSession();
  const bindP = bindSessionExtensions(KEY, session); // 不先 await：confirm/select 卡要等我们经 pendingAsks 回答案
  // probeB 的 confirm 卡先到 → 经 pendingAsks 表回「确认」
  await waitUntil(() => frames.some((f) => f.type === "ask" && f.event === "new" && f.options?.[0] === "确认"));
  const confirmAsk = frames.find((f) => f.type === "ask" && f.options?.[0] === "确认");
  pendingAsks.get(confirmAsk.id)!.resolve("确认");
  // select 卡 → 回「甲」
  await waitUntil(() => frames.some((f) => f.type === "ask" && f.event === "new" && f.options?.includes("甲")));
  const selectAsk = frames.find((f) => f.type === "ask" && f.options?.includes("甲"));
  pendingAsks.get(selectAsk.id)!.resolve("甲");
  await bindP;
  const a = (globalThis as any).__extBindA, b = (globalThis as any).__extBindB;
  expect(a.sessionStart).toBe(1);
  expect(b.confirm).toBe(true);                 // confirm → 提问卡 → 「确认」→ true
  expect(b.select).toBe("甲");                  // select → 提问卡 → 选项原样返回
  expect(frames.some((f) => f.key === KEY && f.type === "plugin-notify" && f.message === "hello-from-probe" && f.level === "info")).toBe(true);
  const st = frames.find((f) => f.key === KEY && f.type === "plugin-status" && f.statusKey === "tokenSpeed");
  expect(st && String(st.text).includes("255.7 tok/s")).toBe(true);
  expect(String(pluginStatusOf(KEY).tokenSpeed).includes("255.7 tok/s")).toBe(true); // 状态行按会话留存
  off();
});

// ---------- 4.2 帧 key 带 #seq：会话线重开（curSeq>1）时 UI 按 #N 过滤，裸 key 会被丢弃 ----------
// 2026-12-11 实测：插件帧用裸 key、正文帧用 ekey(key) → 重开过的会话（#2）能看到正文却看不到速度胶囊。
test("ekey 线标识：会话线重开（curSeq>1）时插件帧必须带 #seq，否则 UI 按 #N 过滤会全丢弃", async () => {
  resetGlobals();
  const { session, frames, off } = await makeSession();
  setActiveSeq(KEY, 2); // 模拟会话线重开：视图 key 变成 `${KEY}#2`，正文帧已走 ekey
  const LINE = `${KEY}#2`;
  const bindP = bindSessionExtensions(KEY, session);
  await waitUntil(() => frames.some((f) => f.type === "ask" && f.event === "new" && f.options?.[0] === "确认"));
  pendingAsks.get(frames.find((f) => f.type === "ask" && f.options?.[0] === "确认")!.id)!.resolve("取消");
  await waitUntil(() => frames.some((f) => f.type === "ask" && f.event === "new" && f.options?.includes("甲")));
  pendingAsks.get(frames.find((f) => f.type === "ask" && f.options?.includes("甲"))!.id)!.resolve("甲");
  try { await bindP; } finally { deleteActiveSeq(KEY); }
  // 插件发出的帧全部用线标识：裸 KEY 一帧都不因带
  expect(frames.filter((f) => f.key === KEY).length).toBe(0);
  expect(frames.some((f) => f.key === LINE && f.type === "plugin-notify" && f.message === "hello-from-probe")).toBe(true);
  expect(frames.some((f) => f.key === LINE && f.type === "plugin-status" && f.statusKey === "tokenSpeed")).toBe(true);
  expect(frames.some((f) => f.key === LINE && f.type === "ask" && f.event === "new")).toBe(true);
  // 状态行的内部键仍是会话 key（按会话留存，与线无关）
  expect(String(pluginStatusOf(KEY).tokenSpeed).includes("tok/s")).toBe(true);
  off();
});

// ---------- 4.4：官方示例冒烟（verify.sh extension-bind 步骤的数据面；SDK 升级必过） ----------

// 官方示例 notify.ts（agent_settled → 终端通知）：本宿主无终端，通知走 process.stdout.write 的 OSC 777 序列 ——
// 拦截 stdout 断言字节到达，即「官方界面类示例在无界面绑定下通知有出口」的直接证据
test("官方示例 notify.ts：绑定后 agent_settled 通知到达宿主 stdout（OSC 777）", async () => {
  const { session, off } = await makeSession([OFFICIAL_NOTIFY]);
  await session.bindExtensions({ uiContext: buildExtensionUIContext(KEY) as any, mode: "rpc" });
  const orig = process.stdout.write;
  let captured = "";
  (process.stdout as any).write = function (chunk: any, ...rest: any[]) { captured += String(chunk); return (orig as any).apply(process.stdout, [chunk, ...rest]); };
  try {
    await session.prompt("hi");
    try { await session.waitForIdle(); } catch {}
    await waitUntil(() => captured.includes("\u001b]777;notify;"), 3000);
  } finally { (process.stdout as any).write = orig; }
  expect(captured.includes("\u001b]777;notify;")).toBe(true);
  off();
}, 20000); // 假模型回合 + settled 事件：放宽单测超时（bun 默认 5s）

// 官方示例 custom-footer.ts（registerCommand + ctx.ui.setFooter）：兼做 4.3 命令通道验证——
// 列表出命令（无参形态）、runExtensionCommand 执行不炸（setFooter 到 kernel 空实现）、未知命令拒执行
test("官方示例 custom-footer.ts：registerCommand 进命令列表（4.3），执行不炸，未知命令拒执行", async () => {
  const { session, off } = await makeSession([OFFICIAL_FOOTER]);
  await bindSessionExtensions(KEY, session);
  const cmds = listExtensionCommands(session);
  const footer = cmds.find((c) => c.name === "footer");
  expect(footer).toBeDefined();
  expect(footer!.hasArgs).toBe(false); // 无参补全 → 直接执行，不弹参数表单
  expect(await runExtensionCommand(session, "footer", "")).toBe(true);  // 执行（setFooter 到 kernel no-op，不崩）
  expect(await runExtensionCommand(session, "footer", "")).toBe(true);  // toggle 回关：setFooter(undefined) 同样安全
  expect(await runExtensionCommand(session, "no-such-cmd", "")).toBe(false); // 未知命令：拒执行（不当模型输入）
  off();
});

// ---------- 4.3 路由：/commands 两条路由与 /prompt 斜杠分支（真实 runRole 装配，无替身） ----------
// 夹具（须先于动态 import agent 写好：workflow.ts 模块加载期读 workflow.json/roles.json）：
// 探针插件经 workspace.json mcp 连接器挂进 runRole 的 additionalExtensionPaths（与生产安装同一条装配线），
// 注册 ping（无参）/ needargs（带参数补全位）两个命令；命令 handler 经 kernel uiContext notify 回 pong。
const REPO2 = join(ISO, "projects", "demo", "repo");
mkdirSync(REPO2, { recursive: true });
writeFileSync(join(ISO, "workflow.json"), JSON.stringify({ picked: { role: "explorer", auto: true }, confirmed: { gate: "human" }, developing: { role: "explorer", auto: false }, done: { role: "explorer", auto: true, gate: "review-pass" }, cased: { role: "explorer", auto: true }, testing: { role: "explorer", auto: true, gate: "test-pass" }, deployed: { gate: "human" } }));
writeFileSync(join(ISO, "roles.json"), JSON.stringify({ explorer: { cwd: "$repo", model: "fake/m1:low", systemPrompt: "你是测试角色。", displayName: "探查", readOnly: true, tools: ["read"] } }));
writeFileSync(join(ISO, "probe-cmd.ts"), `\nexport default function (pi: any) {
  pi.registerCommand("ping", { description: "探针命令：notify 回 pong:<args>", handler: async (args: string, ctx: any) => { ctx.ui.notify("pong:" + String(args ?? ""), "info"); } });
  pi.registerCommand("needargs", { description: "带参数位探针", getArgumentCompletions: () => [{ value: "x", label: "x" }], handler: async () => {} });
}
`);
writeFileSync(join(ISO, "projects", "demo", "workspace.json"), JSON.stringify({ name: "demo", path: REPO2, mcp: [{ name: "probe", path: "probe-cmd.ts", enabled: true }] }));
writeFileSync(join(ISO, "current-workspace"), "demo");

const agent = await import("./core/agent");
const routesMod = await import("./routes/agent");
const { withRouteParam } = await import("./routes/types");
const { setCurrentWorkspace } = await import("./core/workspace");
setCurrentWorkspace("demo");
const routes = routesMod.agentRoutes({ ag: agent as any });
const CMD_KEY = "c-cmdtest:explorer";
const routeFrames: any[] = [];
const offRouteFrames = subscribe((data) => { try { routeFrames.push(JSON.parse(String(data).replace(/^data: /, "").trim())); } catch { /* 忽略 */ } });
afterEach(() => { for (const key of [...agent.sessions.keys()]) agent.disposeSession(key); }); // 收会话与看门狗计时器

test("GET /commands：探针命令进列表（hasArgs 探参正确）；拉列表不触发回合 → 看门狗立即停，不被误杀", async () => {
  const res = await routes["GET /commands"](new Request("http://x/commands?id=c-cmdtest&role=explorer"));
  expect(res.status).toBe(200);
  const j = await res.json();
  expect(j.role).toBe("explorer");
  const ping = (j.commands as any[]).find((c) => c.name === "ping");
  const needargs = (j.commands as any[]).find((c) => c.name === "needargs");
  expect(ping && ping.hasArgs === false).toBe(true);  // 无参数补全位 → 前端直接执行不弹表单
  expect(needargs && needargs.hasArgs === true).toBe(true);
  expect(agent.watchGet!(CMD_KEY)).toBeUndefined();   // 修复点：建会话的 watchStart 已被立即 watchStop（否则 2 分钟后误报僵死强杀）
});

test("POST /commands/:name：已知命令派发（notify 帧到达）；收尾后看门狗兑底已停（无模型回合也停）", async () => {
  const req = withRouteParam(new Request("http://x/commands/ping", { method: "POST", body: JSON.stringify({ id: "c-cmdtest", role: "explorer", args: "hi" }) }), "name", "ping");
  const res = await routes["POST /commands/:name"](req);
  expect(res.status).toBe(200);
  const j = await res.json();
  expect(j.command).toBe("ping");
  await waitUntil(() => routeFrames.some((f) => f.type === "plugin-notify" && f.message === "pong:hi"));
  // 命令路径的 done 在兑底 watchStop 之后同步发出（同一同步块）；且需取 notify 【之后】的 done——
  // runRole 对新会话有开场回合（角色边界注入），其收尾 done 更早、不能作断言依据
  const notifyIdx = routeFrames.map((f) => `${f.type}:${f.message ?? ""}`).lastIndexOf("plugin-notify:pong:hi");
  await waitUntil(() => routeFrames.slice(notifyIdx + 1).some((f) => f.type === "done" && String(f.key).startsWith(CMD_KEY)));
  expect(agent.watchGet!(CMD_KEY)).toBeUndefined(); // 修复点：不触发模型回合的命令收不到 agent_settled，兑底 watchStop 必须生效
});

test("未知命令人话提示：POST /commands/:name 404；/prompt 斜杠分支 400（不再整条发模型或抛 SDK 错）", async () => {
  const r1 = await routes["POST /commands/:name"](withRouteParam(new Request("http://x/commands/nope", { method: "POST", body: JSON.stringify({ id: "c-cmdtest", role: "explorer" }) }), "name", "nope"));
  expect(r1.status).toBe(404);
  expect((await r1.json()).error).toContain("未知命令 /nope");
  const r2 = await routes["POST /prompt"](new Request("http://x/prompt", { method: "POST", body: JSON.stringify({ id: "c-cmdtest", role: "explorer", message: "/nosuch hi" }) }));
  expect(r2.status).toBe(400);
  const pj = await r2.json();
  expect(pj.error).toContain("未知命令 /nosuch");
  expect(pj.error).toContain("⌘K"); // 人话提示：指向命令面板
});

test("/prompt 斜杠分支：已知命令即时派发（不进模型输入），审计落盘 action=command", async () => {
  const res = await routes["POST /prompt"](new Request("http://x/prompt", { method: "POST", body: JSON.stringify({ id: "c-cmdtest", role: "explorer", message: "/ping from-prompt" }) }));
  expect(res.status).toBe(200);
  expect((await res.json()).command).toBe("ping");
  await waitUntil(() => routeFrames.some((f) => f.type === "plugin-notify" && f.message === "pong:from-prompt"));
  const nIdx = routeFrames.map((f) => `${f.type}:${f.message ?? ""}`).lastIndexOf("plugin-notify:pong:from-prompt");
  await waitUntil(() => routeFrames.slice(nIdx + 1).some((f) => f.type === "done" && String(f.key).startsWith(CMD_KEY)));
  expect(agent.watchGet!(CMD_KEY)).toBeUndefined();
  const auditLog = readFileSync(join(ISO, "audit.log"), "utf8");
  expect(auditLog.includes('"action":"command"') && auditLog.includes("/ping from-prompt")).toBe(true); // 审计落盘（AUDIT_FILE=WF_ROOT/audit.log）
});

afterAll(() => { offRouteFrames(); fakeLLM.stop(true); }, 30_000);

}
