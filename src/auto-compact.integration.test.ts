// auto-compact.integration.test.ts — pi 1.8 升级批次 4：双轨压缩真管线验收
//
// 验证（docs/PLAN-SDK-UPGRADE.md 批次 4 / TODO-CONTEXT-COMPACT）：
//   1. 引擎轨：syncCompactionOverrides 把 reserveTokens=0.2×window 落进 settings.json 的
//      compaction.modelOverrides，键与 `${model.provider}/${model.id}` 精确对齐
//   2. kernel 轨：长中文会话（引擎 chars/3.5 口径完全不觉得挤）在 session.prompt 发送前被
//      maybeCompactBeforeSend 的 CJK 加权估算兜底触发 → 调引擎 compact → compaction_start/end
//      事件 + CompactionEntry 落盘
//   3. 压缩质量：早期消息要点（ARTIFACT-REF）被送进摘要请求；压缩摘要回灌后续请求；
//      后续对话正常
//   4. 短会话零影响：低水位会话不触发任何压缩
//
// mock provider：inline factory pi.registerProvider + streamSimple 本地构造 AssistantMessageEventStream
// （官方示例 custom-provider-gitlab-duo 同款机制），usage.input 按 pi-ai estimateContextTokens 实算——
// 水位自洽，引擎/kernel 判定都按真实请求大小走。
// 隔离目录由 scripts/run-integration.sh auto-compact 提供。
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { desiredCompactionOverrides, syncCompactionOverrides } from "./core/compaction-overrides";
import { maybeCompactBeforeSend, compactionLog } from "./core/auto-compact";

const ISO = process.env.PI_WORKFLOWS_ROOT ?? "";
const ISO_OK = Boolean(ISO && ISO.includes("compact-it"));
if (!ISO_OK) {
  describe.skip("auto-compact 集成（需隔离：scripts/run-integration.sh auto-compact）", () => { test("未隔离，跳过", () => {}); });
} else {
const AGENT_DIR = process.env.TEAM_PI_AGENT_DIR!;
const REPO = ISO;

// ---------- 配置：窗口 20000 / reserve 4000（触发点 16000）/ keepRecent 500 ----------
const PROVIDER = "mockcp";
const MODEL_ID = "mock-model";
const MODEL = {
  id: MODEL_ID, name: "mock-model", api: "openai-completions" as const, provider: PROVIDER,
  baseUrl: "http://127.0.0.1:9/v1", reasoning: false, input: ["text" as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 20000, maxTokens: 8192,
};
mkdirSync(AGENT_DIR, { recursive: true });
const SETTINGS_FILE = join(AGENT_DIR, "settings.json");
const STORE_FILE = join(AGENT_DIR, "models-store.json");
writeFileSync(SETTINGS_FILE, JSON.stringify({ defaultProvider: PROVIDER, defaultModel: MODEL_ID, compaction: { enabled: true, keepRecentTokens: 500 } }));
writeFileSync(STORE_FILE, JSON.stringify({ [PROVIDER]: { models: [{ id: MODEL_ID, contextWindow: MODEL.contextWindow }] } }));
writeFileSync(join(AGENT_DIR, "auth.json"), JSON.stringify({ [PROVIDER]: { type: "api_key", key: "k" } }));
writeFileSync(join(AGENT_DIR, "models.json"), JSON.stringify({ providers: {} }));

// 引擎轨：同步 overrides 并断言（0.2×20000=4000；键与 pi 的 provider/modelId 对齐）
const syncRes = syncCompactionOverrides(SETTINGS_FILE, STORE_FILE);
const settingsOnDisk = JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));

// ---------- mock provider：记录请求 + 压缩请求返回固定摘要 ----------
interface RecordedReq { isSummary: boolean; inputTokens: number; allText: string }
const requests: RecordedReq[] = [];
const MOCK_SUMMARY = "MOCK-SUMMARY：用户在做双轨压缩验收；关键产物引用已保留（ARTIFACT-REF-A/B/C）。";
const SUMMARY_SYSTEM_KEY = "context summarization assistant"; // pi compaction SUMMARIZATION_SYSTEM_PROMPT 特征

function mockStreamSimple(model: any, context: any) {
  const stream = createAssistantMessageEventStream();
  void (async () => {
    try {
      const sys = (context.messages ?? []).find((m: any) => m.role === "system");
      const isSummary = typeof sys?.content === "string" && sys.content.includes(SUMMARY_SYSTEM_KEY);
      const est = estimateContextTokens(context).tokens;
      const allText = (context.messages ?? []).map((m: any) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      requests.push({ isSummary, inputTokens: est, allText });
      const text = isSummary ? MOCK_SUMMARY : `第${requests.filter((r) => !r.isSummary).length}轮回复OK`;
      const usage = { input: est, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: est + 40, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      const base = { api: "openai-completions", provider: PROVIDER, model: MODEL_ID, usage, timestamp: Date.now() };
      const empty: any = { role: "assistant", content: [], stopReason: "stop", ...base };
      const full: any = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", ...base };
      stream.push({ type: "start", partial: empty });
      stream.push({ type: "text_start", contentIndex: 0, partial: empty });
      stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: full });
      stream.push({ type: "text_end", contentIndex: 0, content: text, partial: full });
      stream.push({ type: "done", reason: "stop", message: full });
      stream.end(full);
    } catch { stream.end(); }
  })();
  return stream;
}

const mockProviderFactory = {
  name: "mockcp-provider", hidden: true,
  factory: (pi: any) => pi.registerProvider(PROVIDER, { name: "MockCP", baseUrl: MODEL.baseUrl, api: MODEL.api, models: [MODEL], streamSimple: mockStreamSimple }),
};

const modelRuntime = await ModelRuntime.create({ authPath: join(AGENT_DIR, "auth.json"), modelsPath: join(AGENT_DIR, "models.json"), modelsStorePath: STORE_FILE, refreshOnCreate: false });
const settingsManager = SettingsManager.create(REPO, AGENT_DIR);
const resourceLoader = new DefaultResourceLoader({
  cwd: REPO, agentDir: AGENT_DIR, settingsManager,
  noExtensions: true, extensionFactories: [mockProviderFactory as any],
  noSkills: true, noContextFiles: true,
});
await resourceLoader.reload();
const sm = SessionManager.create(REPO, join(AGENT_DIR, "sessions-it"));
mkdirSync(join(AGENT_DIR, "sessions-it"), { recursive: true });
const { session } = await createAgentSession({
  cwd: REPO, noTools: "all", model: MODEL as any,
  modelRuntime, resourceLoader, sessionManager: sm, settingsManager,
} as any);

const events: any[] = [];
session.subscribe((e: any) => events.push(e));

// 每条消息 10000 汉字：pi 口径 ~2857 tok（引擎觉得远没满），CJK 口径 10000 tok（kernel 视角真实水位）
const longMsg = (tag: string) => `${tag} 引用标记【${tag}】。\n${"验收长会话中文文本。".repeat(Math.ceil(10000 / 9))}`;

const reply = async (text: string) => { await session.prompt(text); await session.waitForIdle(); };

describe("批次 4：双轨压缩真管线", () => {
  test("引擎轨：overrides 落盘且键与 pi 的 provider/modelId 对齐", () => {
    expect(syncRes.changed).toBe(true);
    const desired = desiredCompactionOverrides(JSON.parse(readFileSync(STORE_FILE, "utf8")) as any);
    expect(desired[`${PROVIDER}/${MODEL_ID}`]).toEqual({ reserveTokens: 4000 });
    expect(settingsOnDisk.compaction.modelOverrides[`${PROVIDER}/${MODEL_ID}`]).toEqual({ reserveTokens: 4000 });
    // pi 运行时侧对齐：session 的模型就是 mockcp/mock-model（键左半与 provider 字段一致）
    expect(session.agent.state.model.provider).toBe(PROVIDER);
    expect(session.agent.state.model.contextWindow).toBe(20000);
  });

  test("长会话：发送前自动压缩 → CompactionEntry 落盘 → 摘要送入/回灌 → 后续对话正常", async () => {
    await reply(longMsg("ARTIFACT-REF-A")); // 水位 ~3-4k，正常
    await reply(longMsg("ARTIFACT-REF-B")); // ~7k
    await reply(longMsg("ARTIFACT-REF-C")); // ~10k（引擎口径远低于 16000 触发点，引擎不压缩）
    const beforeCompaction = requests.filter((r) => !r.isSummary).length;
    expect(beforeCompaction).toBe(3);

    // kernel 轨：D 发送前检查（与 src/core/agent.ts 各 prompt 调用点同款接入）
    await maybeCompactBeforeSend("compact-it-key", session);
    const compactionEvents = events.filter((e) => e.type === "compaction_start" || e.type === "compaction_end");
    expect(compactionEvents.some((e) => e.type === "compaction_start")).toBe(true);
    const end = compactionEvents.find((e) => e.type === "compaction_end");
    expect(end?.aborted).toBe(false);
    expect(compactionLog.get("compact-it-key")?.at).toBeTruthy();

    // CompactionEntry 已落盘（会话分支可见）
    const branch = (session as any).sessionManager.getBranch?.() ?? [];
    expect(branch.some((e: any) => e.type === "compaction")).toBe(true);

    // 压缩质量①：早期消息要点送进了摘要请求（serializeConversation 的 <conversation> 全文）；
    // C 轮属 keepRecent 保留段（正确行为：最近消息不进摘要，原样保留）
    const summaryReqs = requests.filter((r) => r.isSummary);
    expect(summaryReqs.length).toBe(1);
    expect(summaryReqs[0].allText).toContain("ARTIFACT-REF-A");
    expect(summaryReqs[0].allText).toContain("ARTIFACT-REF-B");

    // 压缩后后续对话正常：摘要回灌 + keepRecent 段（C）原样保留 + 新消息在请求里
    await reply("压缩后第一条：引用 ARTIFACT-REF-D 继续。");
    const postReqs = requests.filter((r) => !r.isSummary);
    expect(postReqs.length).toBe(beforeCompaction + 1);
    expect(postReqs[postReqs.length - 1].allText).toContain(MOCK_SUMMARY); // 摘要回灌
    expect(postReqs[postReqs.length - 1].allText).toContain("ARTIFACT-REF-C"); // keepRecent 段未丢
    expect(postReqs[postReqs.length - 1].allText).toContain("ARTIFACT-REF-D"); // 新消息在
    const assistantTexts = events.filter((e) => e.type === "message_end" && e.message?.role === "assistant")
      .map((e) => (Array.isArray(e.message.content) ? e.message.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("") : ""));
    expect(assistantTexts.some((t) => t.includes("第4轮回复OK"))).toBe(true);
  });

  test("短会话零影响：低水位不触发压缩", async () => {
    const sm2 = SessionManager.create(REPO, join(AGENT_DIR, "sessions-it"));
    const { session: s2 } = await createAgentSession({
      cwd: REPO, noTools: "all", model: MODEL as any,
      modelRuntime, resourceLoader, sessionManager: sm2, settingsManager,
    } as any);
    const ev2: any[] = [];
    s2.subscribe((e: any) => ev2.push(e));
    await s2.prompt("短会话一句话"); await s2.waitForIdle();
    await maybeCompactBeforeSend("compact-it-short", s2);
    expect(ev2.filter((e) => e.type.startsWith("compaction")).length).toBe(0);
    expect(compactionLog.get("compact-it-short")).toBeUndefined();
    s2.dispose();
  });

  test("引擎阈值生效性旁证：压缩触发点与 0.8×window 对齐（settings 侧 reserve=0.2×window）", () => {
    // 引擎自动压缩触发条件 contextTokens > window - reserveTokens = 20000-4000 = 16000 = 0.8×window
    // 与 kernel 轨 shouldCompactBeforeSend 的 0.8 比例一致——双轨合一
    expect(settingsOnDisk.compaction.modelOverrides[`${PROVIDER}/${MODEL_ID}`].reserveTokens / 20000).toBe(0.2);
  });
});

// 会话文件落在隔离目录，由 run-integration.sh 的 it-runner END 统一清理，无生产残留
}
