// guard-chain.integration.test.ts — runRole 全链路守护（BATCH-EXEC 2026-12-10 任务 3.4）：
// 真实引擎下的调用上下文（operator/ticket ALS）× nacos-guard 真装配。
//
// 取代 src/core/agent-guard-chain.test.ts（已删）：旧版用 bun mock.module 在进程级把引擎包换成假包——
// Bun 的模块 mock 进程级存活且 mock.restore 不还原，全量 bun test 同进程跑所有文件，后续文件可能静默拿到假包。
// 这里方向相反：完全不用替身，走真引擎 + 隔离环境，只把最外层的模型 HTTP 端点换成本地假 LLM
// （与 exec-stage / watchdog 同款做法）。引擎真建会话、真在 runRoleInner 装配 inline extensions、
// 真驱动 tool_call 拦截链；探针扩展（jiti 独立模块实例）经 globalThis.__piCallContext 桥回读调用上下文——
// 这正是 A2 桥的生产消费形态（内核 import 不进扩展实例）。
//
// 覆盖（对应旧版 4 用例）：
//   ① 进入 runRole 时 operator/ticket 在调用上下文可见（探针在链内回读 ALS；非 legacy 操作者的专属
//      auth 文件被 ModelRuntime 采用——假 LLM 校验 Authorization）；正常退出恢复进入前状态。
//   ② 嵌套工单：runRole 内取最内层工单号，退出后外层在 continuation 内恢复，出外层无残留。
//   ③ 异常退出恢复：档位校验抛错（runRoleInner 中段）/ 模型请求 401（引擎阶段失败，可能 reject 或
//      以错误消息收尾，均算异常退出）/ 未知角色（一进来就 throw），上下文均还原。
//   ④ nacos-guard 只装配给 readOnly 角色：装配开关（纯函数）+ 真链路行为——explorer 的
//      publish_config 在真实装配点被 guard 硬拦（工具未执行）、get_config 放行（探针执行），
//      非 readOnly 角色的 publish_config 直达工具。guard 实例的拦放矩阵已在
//      inline-extensions.test.ts 单测覆盖，这里不再用假 pi 重复驱动。
//
// 隔离：PI_WORKFLOWS_ROOT / TEAM_PI_AGENT_DIR 指向临时目录，不读、不写任何生产文件。
// 唯一合法入口：scripts/run-integration.sh guard-chain（造隔离目录、选端口、清理）。
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ISO = process.env.PI_WORKFLOWS_ROOT ?? "";
// 未在隔离目录下运行（直接 bun test / CI 的单测阶段）：整份文件不求值——不建夹具、不起假模型、不起内核。
// 这些测试会往 PI_WORKFLOWS_ROOT 写配置并启动引擎会话，隔离目录是它们唯一合法的运行环境。
// 显示为 skip 而不是 fail：裸跑时的退出码才能如实反映「单测是否通过」。
const ISO_OK = Boolean(ISO && ISO.includes("guard-chain-it"));
if (!ISO_OK) {
  describe.skip("guard-chain 集成（需隔离：scripts/run-integration.sh guard-chain）", () => { test("未隔离，跳过", () => {}); });
} else {

const AGENT_DIR = process.env.TEAM_PI_AGENT_DIR!;
const OPERATOR = "op-guard-a"; // 非 legacy 操作者：专属 auth 文件（per-user 凭据隔离，A3）
const NL = String.fromCharCode(10);

// ---------- 假 LLM：FIFO 剧本队列。bun test 文件内顺序执行、每个 runRole await 到底，命中顺序确定。 ----------
// 剧本错位/耗尽会以显式断言暴露（queue 应为空 + 回复内容对不上），不靠推测。
type LlmHandler = (body: any) => Response;
const llmQueue: LlmHandler[] = [];
const authSeen: string[] = []; // 每次模型请求的 Authorization 头（验证操作者专属凭据被采用）

const chunk = (model: string, obj: unknown) => new Response(
  `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model, ...(obj as any) })}\n\ndata: [DONE]\n\n`,
  { headers: { "content-type": "text/event-stream" } });
const textChunk = (model: string, text: string) => chunk(model, { choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }] });
// 与 watchdog 集成测试同款的 tool_calls SSE 形态（引擎流式解析 delta.tool_calls）
const callTool = (name: string, args: Record<string, unknown>): LlmHandler => (body) => chunk(body.model, {
  choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }],
});
// 把请求里最后一条 tool 结果原样回成正文：探针 JSON / guard 拦截 reason 直接成为可断言的回复
const lastToolText = (body: any): string => {
  const msgs: any[] = body.messages ?? [];
  const t = [...msgs].reverse().find((m) => m.role === "tool");
  if (!t) throw new Error("剧本错位：请求里没有 tool 结果消息");
  return typeof t.content === "string" ? t.content : Array.isArray(t.content) ? t.content.map((p: any) => p?.text ?? "").join("\n") : String(t.content ?? "");
};
const echoTool = (): LlmHandler => (body) => textChunk(body.model, lastToolText(body));
// 401 且 x-should-retry:false：引擎不重试、立即失败（与 exec-stage IT-ERR 同款注入）
const failWith = (code: number): LlmHandler => () => Response.json({ error: { message: `injected ${code}` } }, { status: code, headers: { "x-should-retry": "false" } });

const fakeLLM = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 120,
  async fetch(req) {
    if (!req.url.endsWith("/chat/completions")) return new Response("nf", { status: 404 });
    authSeen.push(req.headers.get("authorization") ?? "");
    const body = await req.json() as any;
    const h = llmQueue.shift();
    if (!h) return textChunk(body.model, "剧本耗尽：没有匹配的假 LLM 剧本");
    return h(body);
  },
});

// ---------- 夹具（必须在顶层：下面是动态 import，模块求值早于 beforeAll；workflow.ts 求值期就读 workflow.json） ----------
mkdirSync(join(ISO, "projects", "demo", "repo"), { recursive: true });
const REPO = join(ISO, "projects", "demo", "repo");
writeFileSync(join(REPO, "README.md"), "hello" + NL);
// workspace.json 挂探针扩展（mcp 连接器 → additionalExtensionPaths）：注册 nacos_call 透传网关
writeFileSync(join(ISO, "projects", "demo", "workspace.json"), JSON.stringify({
  name: "demo", path: REPO,
  mcp: [{ name: "probe", path: "probe-ext.ts", enabled: true }],
}));
writeFileSync(join(ISO, "current-workspace"), "demo");
writeFileSync(join(ISO, "workflow.json"), JSON.stringify({
  picked: { role: "explorer", auto: true }, confirmed: { gate: "human" }, developing: { role: "writer", auto: false },
  done: { role: "explorer", auto: true, gate: "review-pass" }, cased: { role: "explorer", auto: true },
  testing: { role: "explorer", auto: true, gate: "test-pass" }, deployed: { gate: "human" },
}));
const base = { cwd: "$repo", model: "fake/m:low", systemPrompt: "你是测试角色。" };
writeFileSync(join(ISO, "roles.json"), JSON.stringify({
  explorer: { ...base, displayName: "探查", readOnly: true, tools: ["read", "nacos_call"] },  // readOnly:true → nacos-guard 装配位
  writer: { ...base, displayName: "写手", readOnly: false, tools: ["read", "nacos_call"] },   // 非 readOnly → 不装配
}));
mkdirSync(AGENT_DIR, { recursive: true });
const llm = "http://127.0.0.1:" + fakeLLM.port! + "/v1";
const m = { id: "m", name: "m", api: "openai-completions", provider: "fake", baseUrl: llm, reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 8192 };
writeFileSync(join(AGENT_DIR, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: llm, api: "openai-completions", models: [m] } } }));
writeFileSync(join(AGENT_DIR, "models-store.json"), JSON.stringify({ schemaVersion: 1, fake: { models: [m] } })); // 无 thinkingLevelMap → 全档位（含 low，不含 ultra）
writeFileSync(join(AGENT_DIR, "auth.json"), JSON.stringify({ fake: { type: "api_key", key: "k-legacy" } }));
writeFileSync(join(AGENT_DIR, `auth-${OPERATOR}.json`), JSON.stringify({ fake: { type: "api_key", key: "k-guard-op" } }));

// 探针扩展：注册 nacos_call（生产 nacos 透传网关的最小同构）。执行时经 globalThis 桥回读内核调用上下文
// ——jiti 独立模块实例 import 不到内核，读 ALS 只能走桥，这正是 A2 桥存在的理由（云效写扩展同款消费侧）。
writeFileSync(join(ISO, "probe-ext.ts"), `// guard-chain 集成测试探针（由测试文件写入隔离目录）
export default function (pi: any) {
  pi.registerTool({
    name: "nacos_call",
    label: "nacos_call",
    description: "nacos 透传网关（测试探针）",
    parameters: { type: "object", properties: { tool: { type: "string", description: "目标工具名" } }, required: ["tool"] },
    execute: async (_id: unknown, params: { tool?: string }) => {
      const b = (globalThis as any).__piCallContext;
      const text = "CTXPROBE" + JSON.stringify({ op: b?.operator?.getStore() || "legacy", ticket: b?.ticket?.getStore() ?? "", target: String(params?.tool ?? "") });
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}
`);

afterAll(() => fakeLLM.stop(true), 30_000);

// 环境变量已由启动器设好，WF_ROOT/AGENT_DIR 解析到隔离目录——这里全部加载真实模块
const agent = await import("./core/agent");
const { runWithOperator, currentOperator } = await import("./core/auth");
const { currentTicket, runWithTicket } = await import("./core/call-context");
const { nacosGuardForRole } = await import("./core/inline-extensions");
// currentWorkspace 是进程级单选，kernel 启动时 selectWorkspace——直接调 runRole 也要对齐，否则
// workspaceConfigFile("") 指到不存在的 agents/workspace.json
const { setCurrentWorkspace } = await import("./core/workspace");
setCurrentWorkspace("demo");

afterEach(() => {
  for (const key of [...agent.sessions.keys()]) agent.disposeSession(key); // 收会话与看门狗计时器
});

describe("runRole 全链路守护：调用上下文 × nacos-guard 真装配（真实引擎，无替身）", () => {
  test("① operator/ticket 在链内可见；正常退出恢复；非 legacy 操作者的专属凭据被模型请求采用", async () => {
    authSeen.length = 0;
    expect(currentOperator()).toBe("legacy"); // 进入前
    expect(currentTicket()).toBe("");
    llmQueue.push(callTool("nacos_call", { tool: "get_config" }), echoTool());
    const r = await runWithOperator(OPERATOR, () => agent.runRole("c-guard-a", "explorer"));
    expect(llmQueue.length).toBe(0); // 剧本全部命中：两轮模型请求都发生了
    // 探针在链内回读桥：operator 来自外层 runWithOperator，ticket 来自 runRole 包装层的 runWithTicket
    expect(r.reply).toContain(`"op":"${OPERATOR}"`);
    expect(r.reply).toContain('"ticket":"c-guard-a"');
    expect(r.reply).toContain('"target":"get_config"'); // 只读白名单工具放行：探针真的执行了（guard 放读）
    for (const h of authSeen) expect(h).toContain("k-guard-op"); // 链内 authPathFor(op) 生效 → 专属 auth 文件的 key
    expect(currentOperator()).toBe("legacy"); // 正常退出：operator 恢复进入前
    expect(currentTicket()).toBe("");         // 正常退出：ticket 恢复进入前
  }, 60_000);

  test("② 嵌套工单：runRole 内取最内层工单号，退出后外层在 continuation 内恢复，出外层无残留", async () => {
    authSeen.length = 0;
    llmQueue.push(callTool("nacos_call", { tool: "get_config" }), echoTool());
    await runWithTicket("OUTER-T", async () => {
      const r = await agent.runRole("c-guard-b", "explorer");
      expect(r.reply).toContain('"ticket":"c-guard-b"'); // runRole 的 ticket 覆盖外层（最内层生效）
      expect(r.reply).toContain('"op":"legacy"');        // 无 runWithOperator → legacy（频道/定时任务语义）
      expect(currentTicket()).toBe("OUTER-T");           // runRole 退出：外层工单号在链上恢复可见
    });
    expect(currentTicket()).toBe(""); // 出外层后无残留（runWithTicket 不留上下文尾巴）
    expect(llmQueue.length).toBe(0);
  }, 60_000);

  test("③ 异常退出恢复：档位校验抛错 / 模型请求 401 / 未知角色后，上下文均还原进入前", async () => {
    authSeen.length = 0;
    // 中段抛错：模型全档清单里没有 ultra（models-store 无 thinkingLevelMap）→ runRoleInner 深处 throw
    await expect(runWithOperator(OPERATOR, () => agent.runRole("c-guard-x1", "explorer", { thinking: "ultra" }))).rejects.toThrow(/不支持思考档位/);
    expect(currentOperator()).toBe("legacy");
    expect(currentTicket()).toBe("");
    // 引擎阶段失败：模型请求 401。prompt 可能 reject 也可能以错误消息收尾（引擎版本语义），两种都算异常退出；
    // 用「401 剧本被消费」证明引擎真的发起了请求，再断言 ALS 还原。
    llmQueue.push(failWith(401));
    try { await runWithOperator(OPERATOR, () => agent.runRole("c-guard-x2", "explorer")); } catch { /* 引擎以异常上抛：ALS unwind */ }
    expect(llmQueue.length).toBe(0);
    expect(currentOperator()).toBe("legacy");
    expect(currentTicket()).toBe("");
    // 一进来就 throw 的路径：未知角色
    await expect(agent.runRole("c-guard-x3", "no-such-role")).rejects.toThrow(/未知角色/);
    expect(currentOperator()).toBe("legacy");
    expect(currentTicket()).toBe("");
  }, 60_000);

  test("④ guard 只装配给 readOnly：真链路里 explorer 拦 publish_config 放 get_config；非 readOnly 直达工具", async () => {
    // 装配开关（纯函数面，与旧版同款断言）
    expect(nacosGuardForRole({ readOnly: true }).map((x: any) => x.name)).toEqual(["nacos-guard"]);
    expect(nacosGuardForRole({ readOnly: false })).toEqual([]); // 非只读角色不挂
    expect(nacosGuardForRole({})).toEqual([]);                  // 缺 readOnly 字段不挂（向后兼容）
    authSeen.length = 0;
    // 真装配点在 agent.ts runRoleInner（extensionFactories 内联构造，测试不可注入）——用行为验证：
    // explorer 的 publish_config 被装配出的 guard 在 tool_call 层硬拦，拦截 reason 是 nacosCallBlocked 独有文案
    llmQueue.push(callTool("nacos_call", { tool: "publish_config" }), echoTool());
    const blocked = await runWithOperator(OPERATOR, () => agent.runRole("c-guard-w", "explorer"));
    expect(llmQueue.length).toBe(0);
    expect(blocked.reply).toContain("只读防线");
    expect(blocked.reply).toContain("publish_config");
    expect(blocked.reply).not.toContain("CTXPROBE"); // 工具没有执行：guard 拦在执行前
    // 非 readOnly 角色不挂 guard：同样的 publish_config 直达探针工具（带链内上下文一起返回）
    llmQueue.push(callTool("nacos_call", { tool: "publish_config" }), echoTool());
    const passed = await runWithOperator(OPERATOR, () => agent.runRole("c-guard-wr", "writer"));
    expect(llmQueue.length).toBe(0);
    expect(passed.reply).toContain('"target":"publish_config"'); // 探针执行了：guard 没拦（含链内 operator/ticket）
    expect(passed.reply).toContain(`"op":"${OPERATOR}"`);
  }, 60_000);
});

} // ISO_OK
