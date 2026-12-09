// unattended.integration.test.ts — B4 / B5 / C1：两条无人值守路径的行为测试（走真实模块，隔离目录）
//
// 覆盖：
//   C1  once 任务：登记后下一轮巡检即跑、跑完自动 enabled=false；maybeRetro 先建任务再标记。
//   B5  角色变更时，正在流式的会话不被中止（标脏），空闲后复用时才重建；空闲会话立即回收。
//   B4  startChannels 与 saveWecomChannels 用同一个处理器；处理器用频道独立会话、用户消息落历史、
//       不改写 t.project。
//
// 隔离：PI_WORKFLOWS_ROOT / TEAM_PI_AGENT_DIR 指向临时目录（scripts/run-integration.sh unattended）。
// 不连真实企微：只取 makeWecomHandler() 返回的处理器，用假的 reply 回调驱动——handler 内部的
// runRole / appendHist / loadState / refreshRolesIfChanged 全是真实实现，仅最外层传输被替换。
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ticket } from "./core/tickets";

const ISO = process.env.PI_WORKFLOWS_ROOT ?? "";
// 未在隔离目录下运行（直接 bun test / CI 的单测阶段）：整份文件不求值——不建夹具、不起假模型、不起内核。
// 这些测试会往 PI_WORKFLOWS_ROOT 写配置并启动内核，隔离目录是它们唯一合法的运行环境。
// 显示为 skip 而不是 fail：裸跑时的退出码才能如实反映「单测是否通过」。
const ISO_OK = Boolean(ISO && ISO.includes("unattended-it"));
if (!ISO_OK) {
  describe.skip("unattended 集成（需隔离：scripts/run-integration.sh unattended）", () => { test("未隔离，跳过", () => {}); });
} else {
const AGENT_DIR = process.env.TEAM_PI_AGENT_DIR!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NL = String.fromCharCode(10);

// ---------- 假模型：用户消息含 HANG 则挂起（= 正在流式），否则立刻回复 ----------
const hangs: { release: (text: string) => void }[] = [];
const fakeLLM = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 120,
  async fetch(req) {
    if (!req.url.endsWith("/chat/completions")) return new Response("nf", { status: 404 });
    const body = await req.json() as any;
    const userText = flatten(body.messages);
    const sse = (content: string) => {
      const chunk = { id: "x", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] };
      return new Response("data: " + JSON.stringify(chunk) + NL + NL + "data: [DONE]" + NL + NL, { headers: { "content-type": "text/event-stream" } });
    };
    if (userText.includes("HANG")) return new Promise<Response>((resolve) => { hangs.push({ release: (t) => resolve(sse(t)) }); });
    return sse("回复:" + userText.slice(0, 40));
  },
});
function flatten(msgs: any[]): string {
  let out = "";
  for (const m of msgs ?? []) if (m.role === "user") {
    const c = m.content;
    if (typeof c === "string") out += c;
    else if (Array.isArray(c)) for (const p of c) if (p?.type === "text") out += p.text;
  }
  return out;
}

// ---------- 夹具（必须在顶层：下面是动态 import，模块求值早于 beforeAll；workflow.ts 求值期就读 workflow.json） ----------
mkdirSync(join(ISO, "projects", "demo"), { recursive: true });
const REPO = join(ISO, "projects", "demo", "repo");
mkdirSync(REPO, { recursive: true });
writeFileSync(join(REPO, "README.md"), "hello" + NL);
writeFileSync(join(ISO, "projects", "demo", "workspace.json"), JSON.stringify({ name: "demo", path: REPO }));
writeFileSync(join(ISO, "current-workspace"), "demo");
writeFileSync(join(ISO, "workflow.json"), JSON.stringify({
  picked: { role: "assistant", auto: true }, confirmed: { gate: "human" }, developing: { role: "assistant", auto: false },
  done: { role: "assistant", auto: true, gate: "review-pass" }, cased: { role: "assistant", auto: true },
  testing: { role: "assistant", auto: true, gate: "test-pass" }, deployed: { gate: "human" },
}));
const base = { cwd: "$repo", readOnly: true, model: "fake/m1:low", systemPrompt: "你是测试角色 v1。", tools: ["read"] as string[] };
writeFileSync(join(ISO, "roles.json"), JSON.stringify({
  assistant: { ...base, displayName: "助手", general: true },
  analyst: { ...base, displayName: "分析师", general: true }, // maybeRetro 写死用 analyst
}));
mkdirSync(AGENT_DIR, { recursive: true });
const llm = "http://127.0.0.1:" + fakeLLM.port! + "/v1";
const m = { id: "m1", name: "m1", api: "openai-completions", provider: "fake", baseUrl: llm, reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 8192 };
writeFileSync(join(AGENT_DIR, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: llm, api: "openai-completions", models: [m] } } }));
writeFileSync(join(AGENT_DIR, "models-store.json"), JSON.stringify({ schemaVersion: 1, fake: { models: [m] } }));
writeFileSync(join(AGENT_DIR, "auth.json"), JSON.stringify({ fake: { type: "api_key", key: "k" } }));

afterAll(() => { for (const h of hangs) h.release("收尾"); fakeLLM.stop(true); }, 30_000);

// 在测试进程里直接加载真实模块（环境变量已由启动器设好，WF_ROOT/AGENT_DIR 解析到隔离目录）
const channels = await import("./core/channels");
const agent = await import("./core/agent");
const { loadHist } = await import("./core/history");
const { loadSched, saveSched, isDue } = await import("./core/scheduler");

type Handler = (cfg: { name: string; role: string }, chatId: string, text: string, reply: (p: any) => Promise<void>) => Promise<void>;
async function drive(handler: Handler, text: string, name = "测试频道"): Promise<string[]> {
  const replies: string[] = [];
  await handler({ name, role: "assistant" }, "u1", text, async (p: any) => { replies.push(typeof p === "string" ? p : "FILE:" + p.file); });
  return replies;
}
function editRoles(mutate: (r: any) => void): void {
  const roles = JSON.parse(readFileSync(join(ISO, "roles.json"), "utf8"));
  mutate(roles);
  writeFileSync(join(ISO, "roles.json"), JSON.stringify(roles));
}
const deployedTicket = (id: string, sprint: string): Ticket => ({ id, stage: "deployed", updatedAt: new Date().toISOString(), sprint });

describe("B4：企微处理器——启动与保存共用同一实现", () => {
  test("用户消息落历史；会话 ticket 是频道名（不是 __global__）；不改写 t.project", async () => {
    const replies = await drive(channels.makeWecomHandler(), "你好");
    const all = replies.join("|");
    expect(all).toContain("已收到");
    expect(all).toContain("回复:");
    const key = "wecom:测试频道:assistant";
    const userMsgs = loadHist(key).filter((x) => x.who === "user").map((x) => String(x.text));
    expect(userMsgs.some((t) => t.includes("你好"))).toBe(true);
    const st = JSON.parse(readFileSync(join(ISO, "state.json"), "utf8"));
    expect(st.tickets["wecom:测试频道"]).toBeDefined();
    expect(st.tickets["__global__"]).toBeUndefined();
    expect(st.tickets["wecom:测试频道"].project).toBeUndefined(); // 不再被钉到「当前工作区」
    expect(st.tickets["wecom:测试频道"].channel).toBe("测试频道");
    expect(JSON.stringify(JSON.parse(readFileSync(join(ISO, "convs.json"), "utf8")))).toContain("测试频道");
  });

  test("「日志」前缀走 logbot 角色，而不是频道默认角色", async () => {
    const all = (await drive(channels.makeWecomHandler(), "日志 报错", "运维频道")).join("|");
    // logbot 在隔离 roles.json 里不存在 → runRole 抛「未知角色 logbot」→ 回复「处理失败」
    // （若错误地走了频道默认角色，会正常回复「回复:日志 报错」——本用例要排除的正是这个）
    expect(all).not.toContain("回复:日志");
    expect(all).toContain("未知角色 logbot");
  });
});

describe("B5：角色配置变更——不中止流式中的回合", () => {
  test("流式中的会话标脏不被中止；空闲后复用时才重建", async () => {
    const p1 = drive(channels.makeWecomHandler(), "HANG-1", "流式频道");
    for (let i = 0; i < 100 && hangs.length === 0; i++) await sleep(50);
    expect(hangs.length).toBe(1); // 模型请求已发出且挂起 → 会话 isStreaming
    const key = "wecom:流式频道:assistant";
    const before = agent.sessions.get(key)!;
    await sleep(200);
    expect(before.agent.state.isStreaming).toBe(true);

    editRoles((r) => { r.assistant.systemPrompt = "你是测试角色 v2。"; });
    const diff = channels.refreshRolesIfChanged();
    expect(diff.changed).toEqual(["assistant"]);
    expect(agent.sessions.get(key)).toBe(before);          // 会话还在
    expect(before.agent.state.isStreaming).toBe(true);      // 回合没被打断
    expect(agent.dirtySessions.has(key)).toBe(true);        // 但已标脏

    hangs.shift()!.release("完成"); // 放行模型 → 回合正常结束
    await p1;
    await sleep(300);
    expect(agent.sessions.get(key)).toBe(before);           // 尚未复用：旧会话仍在
    expect(agent.dirtySessions.has(key)).toBe(true);

    const replies = await drive(channels.makeWecomHandler(), "第二条", "流式频道"); // 复用 → 重建
    expect(replies.join("|")).toContain("回复:");
    expect(agent.sessions.get(key)).not.toBe(before);
    expect(agent.dirtySessions.has(key)).toBe(false);
  }, 30_000);

  test("空闲会话在配置变更时立即回收", async () => {
    await drive(channels.makeWecomHandler(), "先建会话", "空闲频道");
    const key = "wecom:空闲频道:assistant";
    expect(agent.sessions.get(key)).toBeDefined();
    editRoles((r) => { r.assistant.systemPrompt = "你是测试角色 v3。"; });
    channels.refreshRolesIfChanged();
    expect(agent.sessions.has(key)).toBe(false);
  });

  test("首次调用只记基线：不算「全部新增」，不回收任何会话", async () => {
    await drive(channels.makeWecomHandler(), "基线前", "基线频道");
    const key = "wecom:基线频道:assistant";
    const before = agent.sessions.get(key);
    channels.resetRoleSentinelForTest();
    expect(channels.refreshRolesIfChanged()).toEqual({ changed: [], added: [], removed: [] });
    expect(agent.sessions.get(key)).toBe(before);
  });

  test("配置写坏：不回收会话、基线不被污染；修好后按上次的好配置比对", async () => {
    const key = "wecom:基线频道:assistant";
    const before = agent.sessions.get(key);
    const good = readFileSync(join(ISO, "roles.json"), "utf8");
    writeFileSync(join(ISO, "roles.json"), "{ 这不是 JSON");
    expect(channels.refreshRolesIfChanged()).toEqual({ changed: [], added: [], removed: [] });
    expect(agent.sessions.get(key)).toBe(before);
    writeFileSync(join(ISO, "roles.json"), good); // 原样写回 = 没变
    expect(channels.refreshRolesIfChanged()).toEqual({ changed: [], added: [], removed: [] });
    expect(agent.sessions.get(key)).toBe(before);
    editRoles((r) => { r.assistant.systemPrompt = "你是测试角色 v4。"; });
    expect(channels.refreshRolesIfChanged().changed).toEqual(["assistant"]);
    expect(agent.sessions.has(key)).toBe(false);
  });
});

describe("C1：一次性任务——登记后下一轮巡检即跑，跑完即停", () => {
  test("maybeRetro：先建任务、再标记；任务带 once；已标记不重复登记", () => {
    const state: { tickets: Record<string, Ticket>; retros?: Record<string, string> } =
      { tickets: { "IT-A": deployedTicket("IT-A", "SPRINT-IT"), "IT-B": deployedTicket("IT-B", "SPRINT-IT") } };
    expect(agent.maybeRetro(state)).toBe("SPRINT-IT");
    const t = loadSched()["retro:SPRINT-IT"];
    expect(t).toBeDefined();
    expect(t.once).toBe(true);
    expect(t.enabled).toBe(true);
    expect(state.retros?.["SPRINT-IT"]).toBeDefined();
    expect(agent.maybeRetro(state)).toBeNull();
  });

  test("登记失败时不留「已复盘」标记（下次还能重试）", () => {
    // 让 saveSched 必然失败：schedule.json 这个路径被一个目录占住（writeFileSync → EISDIR）。
    // 不用「目录只读」：schedule.json 文件此时已存在，往只读目录里的已有文件写入是允许的，拦不住。
    const schedFile = join(ISO, "schedule.json");
    const parked = schedFile + ".parked";
    renameSync(schedFile, parked);
    mkdirSync(schedFile);
    const state: { tickets: Record<string, Ticket>; retros?: Record<string, string> } =
      { tickets: { "IT-C": deployedTicket("IT-C", "SPRINT-FAIL"), "IT-D": deployedTicket("IT-D", "SPRINT-FAIL") } };
    const origErr = console.error; console.error = () => {};
    let sp: string | null = null;
    try { sp = agent.maybeRetro(state); }
    finally { console.error = origErr; rmSync(schedFile, { recursive: true, force: true }); renameSync(parked, schedFile); }
    expect(sp).toBe("SPRINT-FAIL");                              // 不抛：登记失败不该拖垮调用方
    expect(state.retros?.["SPRINT-FAIL"]).toBeUndefined();        // 关键：没有留下标记
    expect(loadSched()["retro:SPRINT-FAIL"]).toBeUndefined();     // 任务也确实没写成
    // 路径恢复后再调用 → 这次登记成功
    expect(agent.maybeRetro(state)).toBe("SPRINT-FAIL");
    expect(loadSched()["retro:SPRINT-FAIL"]?.once).toBe(true);
  });

  test("runTask：once 任务执行后 enabled=false，并留下 lastRun", async () => {
    const t0 = loadSched()["retro:SPRINT-FAIL"]!;
    expect(t0.enabled).toBe(true);
    const r = await channels.runTask("retro:SPRINT-FAIL");
    expect(r.skipped).toBeUndefined();
    const t1 = loadSched()["retro:SPRINT-FAIL"];
    expect(t1.enabled).toBe(false);            // 跑完即停
    expect(t1.lastRun?.ok).toBe(true);
    expect(t1.lastRun?.reply).toContain("回复:");
  }, 60_000);

  test("调度循环：once 任务被巡检命中一次，随后不再命中", async () => {
    const t = loadSched()["retro:SPRINT-FAIL"]!;
    expect(isDue(t, new Date())).toBe(false); // 上一用例跑完已 disabled
    // 手动重新启用：下一轮巡检（间隔调到 50ms）应执行并再次停用
    saveSched({ ...loadSched(), "retro:SPRINT-FAIL": { ...t, enabled: true } });
    channels.startScheduler(50);
    try {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && loadSched()["retro:SPRINT-FAIL"]!.enabled) await sleep(100);
    } finally { channels.stopSchedulerForTest(); }
    const after = loadSched()["retro:SPRINT-FAIL"]!;
    expect(after.enabled).toBe(false);
    expect(after.history?.[0]?.ok).toBe(true);
  }, 60_000);
});

// G-fix（schedule patch 字段保全）：走真实 adminRoutes 处理器 + 隔离目录 fs 的端到端验证。
// 立项场景：前端行内编辑走 POST /schedule 全量保存，旧实现按固定清单重建对象只回填 lastRun——
// once 与 history 被抹：once 一次性任务被行内编辑后变常驻任务（且 UI 徽标消失、失败台账清零）。
describe("G-fix：POST /schedule patch 字段保全（真实路由处理器）", () => {
  const schedHandler = async (body: unknown) => {
    const { adminRoutes } = await import("./routes/admin");
    const routes = adminRoutes({
      currentWorkspace: () => "demo", setCurrentWorkspace: () => {}, workspaceFile: () => join(ISO, "workspace.json"),
      reloadSessions: () => 0, testMcp: async () => ({ ok: true, message: "" }),
      refreshProviderModelsAndReload: async () => ({ endpoint: "", models: [] }),
      runTask: async () => ({}), memCfgCurrent: () => null,
      disposeSessionsOfRole: () => 0, disposeSessionsOfRoles: () => 0,
    });
    return routes["POST /schedule"]!(new Request("http://x/schedule", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  };

  test("once 任务被行内编辑 patch：once 仍 true，history/lastRun 不丢", async () => {
    saveSched({ "patch:ONCE": { name: "patch:ONCE", cron: "0 0 1 1 *", role: "assistant", prompt: "复盘", enabled: true, once: true,
      lastRun: { at: "2026-12-09T10:00:00", reply: "已跑", ok: true }, history: [{ at: "2026-12-09T10:00:00", ok: true, reply: "已跑" }] } });
    // 行内编辑形态：前端 patch() 带全已知字段（含 once），服务端字段 history/lastRun 不在请求体里
    const res = await schedHandler({ name: "patch:ONCE", cron: "0 0 1 1 *", role: "assistant", prompt: "复盘", enabled: true, once: true, assignee: "新负责人" });
    expect(res.status).toBe(200);
    const t = loadSched()["patch:ONCE"]!;
    expect(t.once).toBe(true);
    expect(t.history?.length).toBe(1);
    expect(t.lastRun?.ok).toBe(true);
    expect(t.assignee).toBe("新负责人");
  }, 30_000);

  test("不带 once 的 patch 不再误清 once（旧实现重建对象丢字段）；坏 cron 仍被 400 拦住", async () => {
    const res = await schedHandler({ name: "patch:ONCE", cron: "0 0 1 1 *", role: "assistant", prompt: "复盘", enabled: true });
    expect(res.status).toBe(200);
    expect(loadSched()["patch:ONCE"]!.once).toBe(true);
    const bad = await schedHandler({ name: "patch:ONCE", cron: "*/0 * * * *", role: "assistant", prompt: "x" });
    expect(bad.status).toBe(400);
  }, 30_000);
});

}
