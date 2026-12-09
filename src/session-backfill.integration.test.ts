// session-backfill.integration.test.ts — pi 1.8 升级批次 2：会话生命周期针对性验证（最深耦合）
//
// 验证三件事（升级计划 docs/PLAN-SDK-UPGRADE.md 批次 2）：
//   a. 瘦历史回灌：appendMessage 手写 assistant 消息形态（content/api/provider/model/usage/stopReason/timestamp）
//      在 1.8 的 SessionManager 权威语义下 buildSessionContext().messages 可见，且真正进入 provider 请求历史
//      （假 LLM 录制请求体逐字段断言——这是「回灌生效」的最强实测证据）
//   b. 孤儿 toolCall 补齐：中断后 assistant 消息里的 toolCall 无结果，按 agent.ts:692-703 形态合成
//      toolResult 后 prompt 不被 pi 拒绝，请求历史带 role:"tool" 结果
//   c. session.prompt / steer(text, images) / waitForIdle / abort 行为不变（abort 附带实测 1.8 新
//      agent_settled {aborted} 字段）
//   附：SessionManager.open/create 签名与显式 sessionDir 落盘规则（PI_SESSION_DIR 对齐）
//
// 直驱 SDK（不起内核 HTTP）：与 src/core/agent.ts 同构的调用形态，隔离目录由 scripts/run-integration.sh backfill 提供。
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createAgentSession, ModelRuntime, SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";

const ISO = process.env.PI_WORKFLOWS_ROOT ?? "";
const ISO_OK = Boolean(ISO && ISO.includes("backfill-it"));
if (!ISO_OK) {
  describe.skip("session-backfill 集成（需隔离：scripts/run-integration.sh backfill）", () => { test("未隔离，跳过", () => {}); });
} else {
const AGENT_DIR = process.env.TEAM_PI_AGENT_DIR!;
const CWD = mkdtempSync(join(ISO, "cwd-"));
const SESSION_DIR = join(AGENT_DIR, "sessions-it");
mkdirSync(SESSION_DIR, { recursive: true });

// ---------- 假 LLM（openai-completions SSE）：录制每个请求体，可按脚本发响应 ----------
const received: any[] = [];             // 每次请求的 body（含 messages）
const sse = (chunks: unknown[]) => new Response(
  chunks.map((c) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m1", ...c as any })}`).join("\n\n") + "\n\ndata: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } });
const release: (() => void)[] = [];     // 挂流控制：测试中手动放行
let hangRequests = 0;                   // >0 时新请求挂起（等 release）
const fakeLLM = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 255,
  async fetch(req) {
    if (!req.url.endsWith("/chat/completions")) return new Response("nf", { status: 404 });
    const body = await req.json() as any;
    received.push(body);
    if (hangRequests > 0) { hangRequests--; await new Promise<void>((r) => release.push(r)); }
    return sse([{ choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }]);
  },
});
const LLM = `http://127.0.0.1:${fakeLLM.port}/v1`;

// ---------- 与 src/core/agent.ts 同构的夹具 ----------
const m = { id: "m1", name: "m1", api: "openai-completions", provider: "fake", baseUrl: LLM, reasoning: true, input: ["text", "image"], contextWindow: 128000, maxTokens: 8192 };
mkdirSync(AGENT_DIR, { recursive: true });
if (!existsSync(join(AGENT_DIR, "models-store.json")))
  writeModelsStore();
function writeModelsStore() {
  const { writeFileSync } = require("node:fs");
  writeFileSync(join(AGENT_DIR, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: LLM, api: "openai-completions", models: [m] } } }));
  writeFileSync(join(AGENT_DIR, "models-store.json"), JSON.stringify({ schemaVersion: 1, fake: { models: [m] } }));
  writeFileSync(join(AGENT_DIR, "auth.json"), JSON.stringify({ fake: { type: "api_key", key: "k" } }));
}
const modelRuntime = await ModelRuntime.create({ authPath: join(AGENT_DIR, "auth.json"), modelsPath: join(AGENT_DIR, "models.json"), modelsStorePath: join(AGENT_DIR, "models-store.json"), refreshOnCreate: false });
// 瘦历史回灌的手写形态——逐字段对齐 agent.ts:680-684
const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const handAssistant = (text: string, ts: number, stop: string = "stop") => ({ role: "assistant", content: [{ type: "text", text }], api: "openai-completions", provider: "fake", model: "m1", usage: ZERO_USAGE, stopReason: stop, timestamp: ts });

async function newSession(sm: SessionManager): Promise<AgentSession> {
  const { session } = await createAgentSession({ cwd: CWD, tools: ["read"], customTools: [], modelRuntime, sessionManager: sm });
  const model = session.modelRuntime.getModel("fake", "m1");
  await session.setModel(model!);
  return session;
}
const lastBody = () => received[received.length - 1];
// 64x64 PNG（足够大不触发 pi 的 inline omit），验证 steer images 真正进入请求
const PNG64 = "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAg0lEQVR4nO3RQQkAMAwEwUiJf1WVUhF9DIWFE5DMztn9esMv6AFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWAFNWIH1ii+7pCsBDzWvaUcAAAAASUVORK5CYII=";

test("create 落盘目录 = 显式 sessionDir（PI_SESSION_DIR 对齐，1.8 open 新会话目录规则变化不影响显式传参）", () => {
  const sm = SessionManager.create(CWD, SESSION_DIR);
  const file = sm.getSessionFile();
  expect(file).toBeDefined();
  expect(file!.startsWith(SESSION_DIR)).toBe(true);
});

test("a. 瘦历史回灌：手写 assistant 消息 buildSessionContext 可见 + 成为 provider 请求历史", async () => {
  const sm = SessionManager.create(CWD, SESSION_DIR);
  const t0 = Date.now();
  sm.appendMessage({ role: "user", content: "旧问题：什么是回灌", timestamp: t0 } as any);
  sm.appendMessage(handAssistant("旧回答：瘦历史回灌就是把工单历史补写进 pi 会话", t0 + 1) as any);
  const ctx = sm.buildSessionContext();
  expect(ctx.messages.length).toBe(2);
  expect((ctx.messages[0] as any).role).toBe("user");
  expect((ctx.messages[1] as any).role).toBe("assistant");
  expect(((ctx.messages[1] as any).content[0] as any).text).toBe("旧回答：瘦历史回灌就是把工单历史补写进 pi 会话");
  expect((ctx.messages[1] as any).stopReason).toBe("stop");

  const session = await newSession(sm);
  await session.prompt("新问题：再讲一遍");
  await session.waitForIdle();
  const body = lastBody();
  const msgs = body.messages;
  // 请求历史必须包含手写的两条 + 新 user 消息（convertToLlm 后 openai-completions 形态）
  const texts = msgs.map((x: any) => typeof x.content === "string" ? x.content : JSON.stringify(x.content));
  expect(texts.some((x: string) => x.includes("旧问题：什么是回灌"))).toBe(true);
  expect(texts.some((x: string) => x.includes("旧回答：瘦历史回灌就是把工单历史补写进 pi 会话"))).toBe(true);
  expect(texts.some((x: string) => x.includes("新问题：再讲一遍"))).toBe(true);
  // 手写 assistant 在请求里是 assistant 角色（不是被吞掉或降级）
  const roles = msgs.map((x: any) => x.role);
  expect(roles).toContain("assistant");
  expect(roles[roles.indexOf("assistant") + 1 === roles.length - 1 ? roles.length - 2 : roles.length - 1]).toBeDefined();
  session.dispose();
});

test("a2. SessionManager.open 重开（kernel 重启恢复路径）保留手写历史且继续成为请求历史", async () => {
  const sm0 = SessionManager.create(CWD, SESSION_DIR);
  const file = sm0.getSessionFile();
  sm0.appendMessage({ role: "user", content: "重启前的问题", timestamp: Date.now() } as any);
  sm0.appendMessage(handAssistant("重启前的回答", Date.now()) as any);
  // 与 agent.ts:676 同构：open(file, sessionDir, cwdOverride)
  const sm = SessionManager.open(file!, SESSION_DIR, CWD);
  expect(sm.buildSessionContext().messages.length).toBe(2);
  const session = await newSession(sm);
  await session.prompt("重启后的问题");
  await session.waitForIdle();
  const texts = lastBody().messages.map((x: any) => typeof x.content === "string" ? x.content : JSON.stringify(x.content));
  expect(texts.some((x: string) => x.includes("重启前的问题"))).toBe(true);
  expect(texts.some((x: string) => x.includes("重启前的回答"))).toBe(true);
  expect(texts.some((x: string) => x.includes("重启后的问题"))).toBe(true);
  session.dispose();
});

test("b. 孤儿 toolCall 补齐：合成 toolResult（agent.ts:692-703 形态）后 prompt 不被拒且结果进请求历史", async () => {
  const sm = SessionManager.create(CWD, SESSION_DIR);
  // 模拟 kernel 进程重启：历史里有 toolCall 没有结果
  sm.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "call_orphan_1", name: "read", arguments: { path: "README.md" } }], api: "openai-completions", provider: "fake", model: "m1", usage: ZERO_USAGE, stopReason: "toolUse", timestamp: Date.now() } as any);
  const before = sm.buildSessionContext().messages;
  expect(before.some((x: any) => x.role === "assistant")).toBe(true);
  // 补齐（同 agent.ts 逻辑）
  sm.appendMessage({ role: "toolResult", toolCallId: "call_orphan_1", toolName: "read",
    content: [{ type: "text", text: "[中断] kernel 进程重启，该工具调用的结果已丢失。此错误不代表工具不可用——请重新调用同一工具重试。" }], isError: true, timestamp: Date.now() } as any);
  const session = await newSession(sm);
  // 不抛 = pi 未拒（若 dangling toolCall 校验失败，prompt 会 throw）
  await session.prompt("继续刚才的任务");
  await session.waitForIdle();
  const msgs = lastBody().messages;
  const toolMsg = msgs.find((x: any) => x.role === "tool");
  expect(toolMsg).toBeDefined();
  expect(toolMsg.tool_call_id).toBe("call_orphan_1");
  session.dispose();
});

test("c1. steer(text, images) 行为不变：流式中插话入队并在下一请求送达", async () => {
  const sm = SessionManager.create(CWD, SESSION_DIR);
  const session = await newSession(sm);
  const before = received.length; // 基线：前序测试已发过请求，等待条件必须相对基线
  hangRequests = 1; // 第一个请求挂流，制造「流式中」窗口
  const p = session.prompt("长任务开始").catch((e) => { throw e; });
  for (let i = 0; i < 150 && received.length <= before; i++) await Bun.sleep(20);
  expect(received.length).toBeGreaterThan(before);
  const disp = await session.steer("插话：补充一个约束", [{ type: "image", data: PNG64, mimeType: "image/png" }]);
  expect(disp).toBe("queued"); // 1.8 语义：steer 在流式中返回 queued
  for (const r of release.splice(0)) r(); // 放行挂流 → 模型回 OK → 引擎带着 steering 消息发第二请求
  await p; await session.waitForIdle();
  expect(received.length).toBeGreaterThanOrEqual(2);
  const second = received[received.length - 1];
  const steerMsg = second.messages[second.messages.length - 1];
  expect(typeof steerMsg.content === "string" ? steerMsg.content : JSON.stringify(steerMsg.content)).toContain("插话：补充一个约束");
  const flat = JSON.stringify(second.messages);
  expect(flat).toContain("iVBORw0KGgo"); // PNG 魔数 base64 前缀：images 真正进入请求
  session.dispose();
}, 30_000);

test("c2. abort 行为不变 + 1.8 新 agent_settled {aborted} 字段实测", async () => {
  const sm = SessionManager.create(CWD, SESSION_DIR);
  const session = await newSession(sm);
  const settled: any[] = [];
  session.subscribe((e: any) => { if (e?.type === "agent_settled") settled.push(e); });
  const before = received.length;
  hangRequests = 1;
  const p = session.prompt("会被中断的任务").catch(() => {});
  for (let i = 0; i < 150 && received.length <= before; i++) await Bun.sleep(20);
  expect(received.length).toBeGreaterThan(before);
  await session.abort();          // 不抛、会等到 idle（0.84 同义）
  await p;
  expect(session.agent.state.isStreaming).toBe(false);
  const ev = settled.find((e) => "aborted" in e);
  expect(ev).toBeDefined();
  expect(ev.aborted).toBe(true);  // 1.8 新字段：中断收尾的实测证据
  for (const r of release.splice(0)) r();
  session.dispose();
}, 30_000);
}
