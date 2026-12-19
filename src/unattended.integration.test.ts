// unattended.integration.test.ts — B4 / B5 / C1：两条无人值守路径的行为测试（走真实模块，隔离目录）
//
// 覆盖：
//   C1  once 任务：登记后下一轮巡检即跑、跑完自动 enabled=false；maybeRetro 先建任务再标记。
//   B5  角色变更时，正在流式的会话不被中止（标脏），空闲后复用时才重建；空闲会话立即回收。
//   B4  startChannels 与 saveChannels 用同一个处理器；处理器用频道独立会话、用户消息落历史、
//       不改写 t.project。
//
// 隔离：PI_WORKFLOWS_ROOT / TEAM_PI_AGENT_DIR 指向临时目录（scripts/run-integration.sh unattended）。
// 不连真实企微：只取 makeWecomHandler() 返回的处理器，用假的 reply 回调驱动——handler 内部的
// runRole / appendHist / loadState / refreshRolesIfChanged 全是真实实现，仅最外层传输被替换。
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ticket } from "./core/tickets";

const ISO = process.env.PI_WORKFLOWS_ROOT ?? "";
// 未在隔离目录下运行（直接 bun test / CI 的单测阶段）：整份文件不求值——不建夹具、不起假模型、不起内核。
// 这些测试会往 PI_WORKFLOWS_ROOT 写配置并启动内核，隔离目录是它们唯一合法的运行环境。
// 显示为 skip 而不是 fail：裸跑时的退出码才能如实反映「单测是否通过」。
const ISO_OK = Boolean(ISO?.includes("unattended-it"));
if (!ISO_OK) {
  describe.skip("unattended 集成（需隔离：scripts/run-integration.sh unattended）", () => { test("未隔离，跳过", () => {}); });
} else {
const AGENT_DIR = process.env.TEAM_PI_AGENT_DIR!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NL = String.fromCharCode(10);

// ---------- 假模型：用户消息含 HANG 则挂起（= 正在流式），否则立刻回复 ----------
const hangs: { release: (text: string) => void }[] = [];
// CC-1b：每次请求的最后一条 user 文本（验证交接前缀只在自动换线后的首条消息出现）
const seenPrompts: string[] = [];
// 交接稿样本：结构照录事故外发的两份（区间头 + 消息引用 + Open objectives），内容脱敏改写
const HANDOFF_SAMPLE = 'm00001–m00061 排查记录(已消耗)\n- User said (m00008): "队列为什么卡住"\n- Open objectives: 给出恢复建议 (m00194)';
const fakeLLM = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 120,
  async fetch(req) {
    if (!req.url.endsWith("/chat/completions")) return new Response("nf", { status: 404 });
    const body = await req.json() as any;
    const userText = flatten(body.messages);
    const sse = (content: string) => {
      const chunk = { id: "x", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}${NL}${NL}data: [DONE]${NL}${NL}`, { headers: { "content-type": "text/event-stream" } });
    };
    // HANG 判定只看最后一条 user 消息（本轮是否要求挂起）：排队交付轮的上下文里带着历史 "HANG" 字样，
    // 全量拼接判定会把交付轮也挂死，永远不会回复。
    const msgs = body.messages ?? [];
    const lastUser = [...msgs].reverse().find((m: any) => m.role === "user");
    const lastText = typeof lastUser?.content === "string" ? lastUser.content
      : Array.isArray(lastUser?.content) ? lastUser.content.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("") : "";
    seenPrompts.push(lastText); // 任何分流之前先记录（交接前缀验证用）
    // HANDOFF：模型不回答用户，而是把 billion-context 的压缩交接稿当回复写出来（2026-12-18 企微日志机器人事故）
    if (lastText.includes("HANDOFF")) return sse(HANDOFF_SAMPLE);
    if (lastText.includes("HANG")) return new Promise<Response>((resolve) => { hangs.push({ release: (t) => resolve(sse(t)) }); });
    return sse(`回复:${lastText.slice(0, 40)}`); // 回显最后一条 user 消息：每轮回复可区分（全量拼接会被系统注入占满截断窗口，各轮回复雷同）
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
writeFileSync(join(REPO, "README.md"), `hello${NL}`);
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
const llm = `http://127.0.0.1:${fakeLLM.port!}/v1`;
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
// 与 kernel 启动行为对齐：currentWorkspace 是进程级单选，kernel 启动时 selectWorkspace；
// 不设的话 saveChannels 等真实路由读到空串，workspaceConfigFile("") 会指向不存在的 agents/workspace.json
const { setCurrentWorkspace } = await import("./core/workspace");
setCurrentWorkspace("demo");

// CU-2：drive 助手改为归一消息链路——handler 消费 (adapter, msg)，回复经 Adapter.replyText/replyFile。
// fake adapter 只暴露 handler 需要的面（config/replyText/replyFile/type/name）。
let driveSeq = 0;
async function drive(handler: (a: any, m: any) => Promise<void>, text: string, name = "测试频道", chatId = "u1", chatKind: "group" | "direct" = "direct", userId = chatId): Promise<string[]> {
  const replies: string[] = [];
  const adapter: any = {
    config: { type: "wecom", name, role: "assistant" }, type: "wecom", name,
    replyText: async (_m: any, t: string) => { replies.push(t); },
    replyFile: async (_m: any, f: string) => { replies.push(`FILE:${f}`); },
  };
  await handler(adapter, { msgId: `drive_${++driveSeq}`, chatId, chatKind, userId, threadId: chatKind === "group" ? `${chatId}@${userId}` : userId, text, raw: null });
  return replies;
}
function editRoles(mutate: (r: any) => void): void {
  const roles = JSON.parse(readFileSync(join(ISO, "roles.json"), "utf8"));
  mutate(roles);
  writeFileSync(join(ISO, "roles.json"), JSON.stringify(roles));
}
const deployedTicket = (id: string, sprint: string): Ticket => ({ id, stage: "deployed", updatedAt: new Date().toISOString(), sprint });

describe("B4：企微处理器——启动与保存共用同一实现", () => {
  test("用户消息落历史；会话 ticket 是频道名+聊天维度（不是 __global__）；不改写 t.project；convs 标记私聊", async () => {
    const replies = await drive(channels.makeChannelHandler(), "你好");
    const all = replies.join("|");
    expect(all).toContain("已收到");
    expect(all).toContain("回复:");
    const key = "wecom:测试频道:u1:assistant"; // CU-1：tid 含聊天维度（私聊按人隔离）
    const userMsgs = loadHist(key).filter((x) => x.who === "user").map((x) => String(x.text));
    expect(userMsgs.some((t) => t.includes("你好"))).toBe(true);
    const st = JSON.parse(readFileSync(join(ISO, "state.json"), "utf8"));
    expect(st.tickets["wecom:测试频道:u1"]).toBeDefined();
    expect(st.tickets.__global__).toBeUndefined();
    expect(st.tickets["wecom:测试频道:u1"].project).toBeUndefined(); // 不再被钉到「当前工作区」
    expect(st.tickets["wecom:测试频道:u1"].channel).toBe("测试频道");
    const convs = JSON.parse(readFileSync(join(ISO, "convs.json"), "utf8"));
    expect(convs["wecom:测试频道:u1"].chatKind).toBe("single");
    expect(convs["wecom:测试频道:u1"].chatId).toBe("u1");
    expect(JSON.stringify(convs)).toContain("测试频道");
  });

  test("「日志」前缀走 logbot 角色，而不是频道默认角色", async () => {
    const all = (await drive(channels.makeChannelHandler(), "日志 报错", "运维频道")).join("|");
    // logbot 在隔离 roles.json 里不存在 → runRole 抛「未知角色 logbot」→ 回复「处理失败」
    // （若错误地走了频道默认角色，会正常回复「回复:日志 报错」——本用例要排除的正是这个）
    expect(all).not.toContain("回复:日志");
    expect(all).toContain("未知角色 logbot");
  });

  test("模型把上下文压缩交接稿当回复输出 → 不外发、不落历史、不记为回复，渠道改发明确提示（2026-12-18 事故）", async () => {
    const key = "wecom:交接频道:u-handoff:assistant";
    const all = (await drive(channels.makeChannelHandler(), "帮我查 HANDOFF", "交接频道", "u-handoff")).join("|");
    expect(all).toContain("已收到"); // 入站确认照发
    expect(all).not.toContain("Open objectives"); // 交接稿没有外发
    expect(all).not.toContain("m00001–m00061");
    expect(all).toContain("没有生成回复"); // 改发说得清的提示
    expect(agent.lastReplyOf.get(key)).toBeUndefined(); // 没被记成本轮回复
    const assistantMsgs = loadHist(key).filter((x) => x.who === "assistant").map((x) => String(x.text));
    expect(assistantMsgs.some((t) => t.includes("Open objectives"))).toBe(false); // 没落瘦历史
    // 下一轮正常回复照常送达，且不会被上一轮的旧回复顶替
    const again = (await drive(channels.makeChannelHandler(), "正常问题", "交接频道", "u-handoff")).join("|");
    expect(again).toContain("回复:");
    expect(again).not.toContain("没有生成回复");
  }, 30_000);

  test("频道会话按任务自动换线：空闲超过 TTL → 开新线并释放旧会话；TTL 内不换（2026-12-19 CC-1）", async () => {
    const { maxSeqInDir } = await import("./core/history");
    const key = "wecom:换线频道:u-rot:assistant";
    await drive(channels.makeChannelHandler(), "第一条", "换线频道", "u-rot");
    const first = agent.sessions.get(key);
    process.env.CHANNEL_TASK_TTL_MS = "600000";
    try {
      await drive(channels.makeChannelHandler(), "紧接着", "换线频道", "u-rot"); // TTL 内：不换线
      expect(agent.sessions.get(key)).toBe(first);
      expect(maxSeqInDir(key)).toBe(1);
      process.env.CHANNEL_TASK_TTL_MS = "1";
      await sleep(1100); // 超过 TTL
      const replies = (await drive(channels.makeChannelHandler(), "隔了一会儿", "换线频道", "u-rot")).join("|");
      expect(replies).toContain("回复:"); // 新线照常回复
      expect(agent.sessions.get(key)).not.toBe(first); // 旧会话已释放，新线建了新会话
      expect(maxSeqInDir(key)).toBe(2);
    } finally { delete process.env.CHANNEL_TASK_TTL_MS; }
  }, 30_000);

  test("自动换线后的第一条消息带交接前缀，之后不带；手动 /new 后不带（2026-12-19 CC-1b）", async () => {
    const key = "wecom:交接频道:u-carry:assistant";
    await drive(channels.makeChannelHandler(), "旧任务的问题", "交接频道", "u-carry");
    process.env.CHANNEL_TASK_TTL_MS = "1";
    try {
      await sleep(1100);
      await drive(channels.makeChannelHandler(), "新任务第一条", "交接频道", "u-carry");
      const first = seenPrompts.at(-1)!;
      expect(first).toContain("<previous-task>"); expect(first).toContain("旧任务的问题"); expect(first).toContain("回复:旧任务的问题");
      process.env.CHANNEL_TASK_TTL_MS = "600000"; // 后续消息不要再触发换线
      await drive(channels.makeChannelHandler(), "新任务第二条", "交接频道", "u-carry");
      expect(seenPrompts.at(-1)).not.toContain("<previous-task>");
    } finally { delete process.env.CHANNEL_TASK_TTL_MS; }
    await drive(channels.makeChannelHandler(), "/new", "交接频道", "u-carry");
    await drive(channels.makeChannelHandler(), "手动开线后第一条", "交接频道", "u-carry");
    expect(seenPrompts.at(-1)).not.toContain("<previous-task>");
  }, 30_000);

  test("机器人正忙时到达的消息不触发换线：照常排队，队列清空后仍在原线（2026-12-19 CC-1）", async () => {
    const { maxSeqInDir } = await import("./core/history");
    const key = "wecom:忙线频道:u-busy:assistant";
    process.env.CHANNEL_TASK_TTL_MS = "1";
    try {
      const p = drive(channels.makeChannelHandler(), "HANG 慢任务", "忙线频道", "u-busy");
      await sleep(300);
      expect(agent.sessions.get(key)?.agent.state.isStreaming).toBe(true);
      await drive(channels.makeChannelHandler(), "排队的那条", "忙线频道", "u-busy");
      expect(agent.pendingQueue(key)).toHaveLength(1);
      hangs.shift()!.release("慢任务完成");
      await p;
      await sleep(1500); // 等 drain 交付排队消息
      expect(agent.pendingQueue(key)).toHaveLength(0);
      expect(maxSeqInDir(key)).toBe(1);
    } finally { delete process.env.CHANNEL_TASK_TTL_MS; }
  }, 30_000);

  test("群聊按人分线：群里 A 的任务没跑完，B 的消息照常处理、不排队（2026-12-19 多人使用）", async () => {
    const name = "多人群频道";
    const keyA = "wecom:多人群频道:g1@uA:assistant";
    const keyB = "wecom:多人群频道:g1@uB:assistant";
    const pA = drive(channels.makeChannelHandler(), "HANG 慢任务", name, "g1", "group", "uA");
    try {
      await sleep(300);
      expect(agent.sessions.get(keyA)?.agent.state.isStreaming).toBe(true);
      const rb = (await drive(channels.makeChannelHandler(), "B 的问题", name, "g1", "group", "uB")).join("|");
      expect(rb).toContain("回复:");
      expect(rb).not.toContain("已排队");
      expect(agent.sessions.get(keyB)).toBeDefined();
      expect(agent.sessions.get(keyB)).not.toBe(agent.sessions.get(keyA));
      hangs.shift()!.release("A 完成");
      await pA;
    } finally {
      while (hangs.length > 0) hangs.shift()!.release("清理"); // 断言失败也不留残留挂起，免得污染同文件后续挂起型用例
      await pA.catch(() => {});
    }
  }, 30_000);

  test("并发槽排队的位次提示会发到企微：两个任务占满槽位后，第三条消息收到「排在第 1 位」（2026-12-19 多人使用）", async () => {
    // 注：简报原稿在释放挂起前 await 第三条 drive——等槽期间 handler 不返回，await 永不落定（实测 60s 超时死锁）；
    // 且第三条是新会话，runRole 冷启动自身也要吃一个并发槽（key 为空不发 onQueue），不预热则排位事件轮不到主回合。
    // 故先预热 q3 会话，并把 await 挪到释放之后；标题与断言逐字保留。
    const h = channels.makeChannelHandler();
    await drive(h, "预热", "排位频道", "q3");
    // let + try 前声明：断言若在早期失败，finally 也能安全引用（不因 TDZ 再抛错盖掉原始错误）
    let p1: Promise<string[]> | undefined;
    let p2: Promise<string[]> | undefined;
    let p3: Promise<string[]> | undefined;
    try {
      p1 = drive(h, "HANG 一", "排位频道", "q1");
      p2 = drive(h, "HANG 二", "排位频道", "q2");
      await sleep(300);
      p3 = drive(h, "第三条", "排位频道", "q3"); // 卡在等槽，先不 await
      await sleep(300); // 给 onQueue 位次回调留出发送窗口
      hangs.shift()!.release("完成");
      hangs.shift()!.release("完成");
      const r3 = (await p3).join("|");
      expect(r3).toContain("排在第 1 位");
      expect(r3).toContain("回复:");
      await Promise.all([p1, p2]);
    } finally {
      while (hangs.length > 0) hangs.shift()!.release("清理"); // 断言失败也不留残留挂起，免得污染同文件后续挂起型用例
      const started = [p1, p2, p3].filter((p): p is Promise<string[]> => p !== undefined);
      await Promise.all(started.map((p) => p.catch(() => {})));
    }
  }, 60_000);

  test("drain 交付间隙（队列已空、isStreaming 未置位）入站不换线：isDraining 并入忙碌判定（2026-12-19 竞态修复）", async () => {
    // 竞态窗口：drainQueue 在 await maybeCompactBeforeSend 上挂起时，队列已 shift 空、isStreaming 未置位——
    // 旧忙碌判定三条件全不满足 → 换线 → openNewLine dispose 掉 drainQueue 手里的旧 session，排队消息静默丢失。
    const { writeHist, setActiveSeq, curSeq } = await import("./core/history");
    const key = "wecom:间隙频道:u-gap:assistant";
    // 造一份时间很旧的当前线历史：若无 drain 保护，maybeRotateChannelLine 会以 ttl 换线
    setActiveSeq(key, 1);
    writeHist(key, 1, { msgs: [{ at: new Date(Date.now() - 2 * 3_600_000).toISOString(), role: "assistant", who: "user", text: "旧任务" }] });
    const seqBefore = curSeq(key);
    const never: any = { agent: { state: { isStreaming: false } }, waitForIdle: () => new Promise(() => {}), prompt: async () => {} };
    agent.drainQueue(key, never); // 第一个 await（waitForIdle）之前就 draining.add(key)——永不 resolve 即钉住交付间隙
    try {
      expect(agent.isDraining(key)).toBe(true);
      expect(channels.maybeRotateChannelLine(key)).toEqual({ rotated: false, reason: null });
      expect(curSeq(key)).toBe(seqBefore); // 当前 seq 不变（没开新线）
    } finally {
      writeHist(key, 1, { msgs: [] }); // 旧历史清掉，避免 TTL 到点后被无关用例撞上
    }
  }, 30_000);

  test("当前线历史损坏：不换线且 console.warn 一行（ENOENT 品牌新线仍静默）（2026-12-19 审查 C）", async () => {
    const { histFile, setActiveSeq } = await import("./core/history");
    const key = "wecom:坏档频道:u-bad:assistant";
    setActiveSeq(key, 1);
    writeFileSync(histFile(key, 1), "{broken json", "utf8");
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...a: unknown[]) => { warns.push(a.map(String).join(" ")); };
    let res: { rotated: boolean; reason: string | null };
    let resEnoent: { rotated: boolean; reason: string | null };
    try {
      res = channels.maybeRotateChannelLine(key); // JSON 损坏（SyntaxError，非 ENOENT）
      const key2 = "wecom:无档频道:u-none:assistant";
      setActiveSeq(key2, 1);
      resEnoent = channels.maybeRotateChannelLine(key2); // 无历史文件 = 品牌新线
    } finally { console.warn = origWarn; }
    expect(res).toEqual({ rotated: false, reason: null }); // 损坏不换线（行为不变）
    expect(warns.some((w) => w.includes(key) && w.includes("历史"))).toBe(true); // 但要有一行告警（含 key）
    expect(resEnoent).toEqual({ rotated: false, reason: null });
    expect(warns.some((w) => w.includes("无档频道"))).toBe(false); // ENOENT 保持静默
    rmSync(histFile(key, 1), { force: true }); // 坏文件清掉
  }, 30_000);
});

describe("B5：角色配置变更——不中止流式中的回合", () => {
  test("流式中的会话标脏不被中止；空闲后复用时才重建", async () => {
    const p1 = drive(channels.makeChannelHandler(), "HANG-1", "流式频道");
    for (let i = 0; i < 100 && hangs.length === 0; i++) await sleep(50);
    expect(hangs.length).toBe(1); // 模型请求已发出且挂起 → 会话 isStreaming
    const key = "wecom:流式频道:u1:assistant";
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

    const replies = await drive(channels.makeChannelHandler(), "第二条", "流式频道"); // 复用 → 重建
    expect(replies.join("|")).toContain("回复:");
    expect(agent.sessions.get(key)).not.toBe(before);
    expect(agent.dirtySessions.has(key)).toBe(false);
  }, 30_000);

  test("空闲会话在配置变更时立即回收", async () => {
    await drive(channels.makeChannelHandler(), "先建会话", "空闲频道");
    const key = "wecom:空闲频道:u1:assistant";
    expect(agent.sessions.get(key)).toBeDefined();
    editRoles((r) => { r.assistant.systemPrompt = "你是测试角色 v3。"; });
    channels.refreshRolesIfChanged();
    expect(agent.sessions.has(key)).toBe(false);
  });

  test("首次调用只记基线：不算「全部新增」，不回收任何会话", async () => {
    await drive(channels.makeChannelHandler(), "基线前", "基线频道");
    const key = "wecom:基线频道:u1:assistant";
    const before = agent.sessions.get(key);
    channels.resetRoleSentinelForTest();
    expect(channels.refreshRolesIfChanged()).toEqual({ changed: [], added: [], removed: [] });
    expect(agent.sessions.get(key)).toBe(before);
  });

  test("配置写坏：不回收会话、基线不被污染；修好后按上次的好配置比对", async () => {
    const key = "wecom:基线频道:u1:assistant";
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
    const parked = `${schedFile}.parked`;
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

// WSClient 最小面 fake：记录 replyStream 回复，emit 驱动进站帧；
// CU-2：多事件注册（adapter 还订阅 connected/disconnected 等）+ connect 触发 connected（状态灯链路可验证）。
// 提升到模块层：CU-1（wecom 全链路）与 CU-2（delta 重连）两块验证共用。
class FakeClient {
  replies: { frameReqId: string; text: string }[] = [];
  disconnects = 0;
  // CU-3：downloadFile 通道（最小合法 PNG 头——saveImageAttachment 魔数嗅探要过）
  static PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  downloadCalls: { url: string; aeskey?: string }[] = [];
  downloadFails = false;
  private handlers: Record<string, ((arg: any) => void)[]> = {};
  on(ev: string, cb: (arg: any) => void) { (this.handlers[ev] ??= []).push(cb); return this; }
  connect() { (this.handlers.connected ?? []).forEach((cb) => cb(null)); return this; }
  disconnect() { this.disconnects++; (this.handlers.disconnected ?? []).forEach((cb) => cb("test-close")); }
  async replyStream(headers: any, _id: string, content: string, _finish?: boolean) { this.replies.push({ frameReqId: String(headers?.headers?.req_id ?? ""), text: content }); return {}; }
  async reply() { return {}; }
  async replyMedia() { return {}; }
  async sendMessage() { return {}; }
  async sendMediaMessage() { return {}; }
  async uploadMedia() { return {}; }
  async downloadFile(url: string, aesKey?: string) {
    this.downloadCalls.push({ url, aeskey: aesKey });
    if (this.downloadFails) throw new Error("download denied");
    return { buffer: FakeClient.PNG, filename: "y.png" };
  }
  emit(frame: any) { (this.handlers.message ?? []).forEach((cb) => cb(frame)); }
}

// ============================ CU-1 真机隔离验证（mock WSClient 全链路，不连真企微）============================
// 覆盖验收 ④：群 A/群 B/私聊 C 三路会话互不串味；重放消息被排重；非文本提示+限频；忙碌插话入 WAL 交付后清；
// GET 响应无明文 secret；save 合并语义（masked 不覆盖）。
// 链路：FakeClient（充当 WSClient）→ WecomAdapter.connect（归一/排重/非文本提示）→ makeChannelHandler（会话映射/WAL 队列）→ 假 LLM。
describe("CU-1：真机隔离验证（mock WSClient 全链路）", () => {
  const CH = "隔离频道";
  // 群聊按人分线（2026-12-19）：会话键的聊天维度 = threadId（群=chatid@发送人 userid，私聊=userid）
  const keyOf = (threadId: string) => `wecom:${CH}:${threadId}:assistant`;
  let seq = 0;
  const frame = (chatId: string, text: string, opts?: { group?: boolean; msgid?: string }) => ({
    headers: { req_id: `req_${++seq}` },
    body: { msgid: opts?.msgid ?? `msg_${++seq}`, aibotid: "bot1", chattype: opts?.group === false ? "single" : "group",
      ...(opts?.group === false ? {} : { chatid: chatId }), from: { userid: opts?.group === false ? chatId : `user_${chatId}` },
      create_time: Date.now(), msgtype: "text", text: { content: text } },
  });
  const settle = async (pred: () => boolean, what: string, timeoutMs = 20_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) { if (pred()) return; await sleep(100); }
    throw new Error(`settle 超时：${what}`);
  };

  test("群A/群B/私聊C 三路会话互不串味；群 @提及 剥离；convs 区分群/私聊", async () => {
    const client = new FakeClient();
    const { WecomAdapter } = await import("./channels/wecom-adapter");
    const ch = new WecomAdapter({ type: "wecom", name: CH, botId: "b", secret: "s", role: "assistant" }, [], client as any);
    ch.onMessage((msg) => void channels.makeChannelHandler()(ch, msg));
    ch.connect();
    client.emit(frame("wr_ga", "@小助手 群A问题"));
    await settle(() => loadHist(keyOf("wr_ga@user_wr_ga")).some((m) => m.who === "assistant" && String(m.text).includes("回复:")), "群A 回复");
    client.emit(frame("wr_gb", "群B问题"));
    await settle(() => loadHist(keyOf("wr_gb@user_wr_gb")).some((m) => m.who === "assistant" && String(m.text).includes("回复:")), "群B 回复");
    client.emit(frame("uc", "私聊问题", { group: false }));
    await settle(() => loadHist(keyOf("uc")).some((m) => m.who === "assistant" && String(m.text).includes("回复:")), "私聊C 回复");

    // 三路历史互相不可见（治串味验收）
    const userTexts = (k: string) => loadHist(k).filter((m) => m.who === "user").map((m) => String(m.text)).join("|");
    expect(userTexts(keyOf("wr_ga@user_wr_ga"))).toContain("群A问题");
    expect(userTexts(keyOf("wr_ga@user_wr_ga"))).not.toContain("群B问题");
    expect(userTexts(keyOf("wr_gb@user_wr_gb"))).toContain("群B问题");
    expect(userTexts(keyOf("wr_gb@user_wr_gb"))).not.toContain("私聊问题");
    expect(userTexts(keyOf("uc"))).toContain("私聊问题");
    expect(userTexts(keyOf("uc"))).not.toContain("群A问题");
    // 群 @提及 剥离：进会话的文本不带 @前缀
    expect(userTexts(keyOf("wr_ga@user_wr_ga"))).not.toContain("@小助手");
    // 每路独立 ticket；convs 标记群/私聊
    const st = JSON.parse(readFileSync(join(ISO, "state.json"), "utf8"));
    expect(st.tickets["wecom:隔离频道:wr_ga@user_wr_ga"]).toBeDefined();
    expect(st.tickets["wecom:隔离频道:wr_gb@user_wr_gb"]).toBeDefined();
    expect(st.tickets["wecom:隔离频道:uc"]).toBeDefined();
    const convs = JSON.parse(readFileSync(join(ISO, "convs.json"), "utf8"));
    expect(convs["wecom:隔离频道:wr_ga@user_wr_ga"].chatKind).toBe("group");
    expect(convs["wecom:隔离频道:uc"].chatKind).toBe("single");
    ch.disconnect();
  }, 30_000);

  test("重放同 msgid 帧被排重：不产生新回复、不进会话历史", async () => {
    const client = new FakeClient();
    const { WecomAdapter } = await import("./channels/wecom-adapter");
    const ch = new WecomAdapter({ type: "wecom", name: CH, botId: "b", secret: "s", role: "assistant" }, [], client as any);
    ch.onMessage((msg) => void channels.makeChannelHandler()(ch, msg));
    ch.connect();
    const f = frame("wr_rd", "会被重放的消息", { msgid: "dup_msg_1" });
    client.emit(f);
    await settle(() => loadHist(keyOf("wr_rd@user_wr_rd")).some((m) => m.who === "assistant" && String(m.text).includes("回复:")), "首轮回复");
    const histBefore = loadHist(keyOf("wr_rd@user_wr_rd")).length;
    const replyCountBefore = client.replies.length;
    client.emit(f); // SDK 重投：同 msgid 原帧重放
    client.emit(frame("wr_rd", "会被重放的消息", { msgid: "dup_msg_1" })); // 重建同 msgid 帧再放一次
    await sleep(800);
    expect(loadHist(keyOf("wr_rd@user_wr_rd")).length).toBe(histBefore); // 历史不变
    expect(client.replies.length).toBe(replyCountBefore);      // 不重复回复
    ch.disconnect();
  }, 30_000);

  test("CU-3：图片消息进模型（下载落盘→回复）；语音仍拒收且回提示限频（同 chat 只提醒一次）；无 msgid 用内容哈希兜底排重", async () => {
    const client = new FakeClient();
    const { WecomAdapter } = await import("./channels/wecom-adapter");
    const ch = new WecomAdapter({ type: "wecom", name: CH, botId: "b", secret: "s", role: "assistant" }, [], client as any);
    ch.onMessage((msg) => void channels.makeChannelHandler()(ch, msg));
    ch.connect();
    // CU-3 #3：图片不再拒收——下载落盘后进模型（假 LLM 回显文本，历史里应出现用户图消息与回复）
    const imgFrame = (msgid: string, chat = "wr_img") => ({
      headers: { req_id: `req_img_${msgid}` },
      body: { msgid, aibotid: "bot1", chattype: "group", chatid: chat, from: { userid: "u_img" }, create_time: Date.now(), msgtype: "image", image: { url: "https://x/y.png", aeskey: "aes_k" } },
    });
    client.emit(imgFrame("img_1"));
    await settle(() => client.downloadCalls.length === 1, "图片下载");
    await settle(() => loadHist(keyOf("wr_img@u_img")).some((m) => m.who === "assistant"), "图片消息首轮回复");
    expect(loadHist(keyOf("wr_img@u_img")).some((m) => m.who === "user")).toBe(true);
    expect(client.downloadCalls[0].aeskey).toBe("aes_k");
    // 语音仍拒收：回「暂不支持」且同 chat 限频（连续只提醒一次）；另一群独立提醒
    const voiceFrame = (msgid: string, chat = "wr_voice") => ({
      headers: { req_id: `req_v_${msgid}` },
      body: { msgid, aibotid: "bot1", chattype: "group", chatid: chat, from: { userid: "u_v" }, create_time: Date.now(), msgtype: "voice", voice: { content: "" } },
    });
    client.emit(voiceFrame("v_1"));
    await sleep(300);
    client.emit(voiceFrame("v_2")); // 同 chat 限频，不回
    await sleep(300);
    client.emit(voiceFrame("v_3", "wr_voice2")); // 另一群独立限频，回
    await sleep(300);
    const nudges = client.replies.filter((r) => r.text.includes("暂不支持该消息类型"));
    expect(nudges.length).toBe(2); // wr_voice 一次 + wr_voice2 一次；v_2 静默（限频）
    // 无 msgid 的重投（msgid 缺失 → 内容哈希兜底排重）：同 chat 同载荷的文本帧重放，只进一次历史、只回一次
    const noId = { headers: { req_id: "req_n1" }, body: { aibotid: "bot1", chattype: "group", chatid: "wr_hash", from: { userid: "u_hash" }, create_time: 1700000000000, msgtype: "text", text: { content: "哈希兜底重放" } } };
    client.emit(noId);
    await settle(() => loadHist(keyOf("wr_hash@u_hash")).some((m) => m.who === "assistant" && String(m.text).includes("回复:")), "哈希帧首轮回复");
    const histBefore = loadHist(keyOf("wr_hash@u_hash")).length;
    const acks = client.replies.filter((r) => r.text.includes("哈希兜底重放")).length;
    client.emit(noId); // 同载荷重放（无 msgid）
    await sleep(800);
    expect(loadHist(keyOf("wr_hash@u_hash")).length).toBe(histBefore);
    expect(client.replies.filter((r) => r.text.includes("哈希兜底重放")).length).toBe(acks); // 不重复回复
    ch.disconnect();
  }, 30_000);

  test("忙碌插话入 WAL（重启可回灌）：排队 ack → 交付 → WAL 清、最终回复回推", async () => {
    const client = new FakeClient();
    const { WecomAdapter } = await import("./channels/wecom-adapter");
    const { walFileName } = await import("./wal-log");
    const ch = new WecomAdapter({ type: "wecom", name: CH, botId: "b", secret: "s", role: "assistant" }, [], client as any);
    ch.onMessage((msg) => void channels.makeChannelHandler()(ch, msg));
    ch.connect();
    client.emit(frame("wr_wal", "HANG-wal首轮"));
    await settle(() => hangs.length > 0, "首轮挂起（isStreaming）");
    client.emit(frame("wr_wal", "排队消息WAL"));
    await settle(() => client.replies.some((r) => r.text.includes("已排队")), "排队 ack");
    // WAL 落盘：pending/<key>.jsonl 含该条（kernel 重启后 restorePendingFromWal 回灌的前提，机制单测见 ticket-queue.test.ts）
    const walFile = join(ISO, "pending", walFileName(keyOf("wr_wal@user_wr_wal")));
    expect(existsSync(walFile)).toBe(true);
    expect(readFileSync(walFile, "utf8")).toContain("排队消息WAL");
    hangs.shift()!.release("首轮完成");
    // 交付：历史出现该用户消息、最终回复（假 LLM 回显排队文本）经 watcher 推回聊天窗口
    await settle(() => loadHist(keyOf("wr_wal@user_wr_wal")).some((m) => m.who === "user" && String(m.text).includes("排队消息WAL")), "排队消息进历史");
    await settle(() => client.replies.some((r) => r.text.includes("排队消息WAL")), "最终回复回推（含排队消息文本的回复）");
    await settle(() => !existsSync(walFile) || !readFileSync(walFile, "utf8").includes("排队消息WAL"), "WAL 已清（交付即 ack）");
    ch.disconnect();
  }, 60_000);

  test("GET /wecom-channels 脱敏（无明文、尾4位+masked）；save 合并语义（masked 不覆盖、secretEnv 不落盘、新频道缺凭据 400）", async () => {
    const wsFile = join(ISO, "projects", "demo", "workspace.json");
    const original = readFileSync(wsFile, "utf8");
    writeFileSync(wsFile, `${JSON.stringify({ ...JSON.parse(original),
      wecomChannels: [
        { name: "敏频道", botId: "b1", secret: "supersecret12345", role: "assistant" },
        { name: "环境变量频道", botId: "b2", secretEnv: "WE_COM_IT_ENVCH_SECRET", role: "assistant" },
      ] }, null, 2)}\n`);
    process.env.WE_COM_IT_ENVCH_SECRET = "envsecret6789";
    try {
      const { metaRoutes } = await import("./routes/meta");
      const routes = metaRoutes({ currentWorkspace: () => "demo", workspaceFile: () => wsFile, memCfgCurrent: () => null });
      const getRes = await routes["GET /wecom-channels"]!({} as Request);
      const body = JSON.stringify(await getRes.json());
      expect(body).not.toContain("supersecret12345");      // REST 响应无明文
      expect(body).not.toContain("envsecret6789");
      expect(body).toContain("***2345");                    // 尾 4 位回显
      expect(body).toContain('"masked":true');
      expect(body).toContain('"secretReady":true');         // env 已配置
      expect(body).toContain("WE_COM_IT_ENVCH_SECRET");

      // save：masked 回显 + 改角色 → secret 保留原值；env 频道原样回存 → secretEnv 通道不落盘。
      // CU-2：保存后一次性迁移到 channels[]（旧 wecomChannels 键移除）；delta 重连（fake client 不连真企微）
      const { setWecomClientFactory } = await import("./channels/wecom-adapter");
      setWecomClientFactory(() => new FakeClient() as any); // reconcile 不连真企微
      const save = (body_: any) => channels.saveChannels(new Request("http://x/channels/save", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body_) }));
      const res = await save({ channels: [
        { name: "敏频道", botId: "b1", secret: "***2345", role: "logbot", enabled: true },
        { name: "环境变量频道", botId: "b2", secret: "", secretEnv: "WE_COM_IT_ENVCH_SECRET", role: "assistant", enabled: true },
      ] });
      expect(res.status).toBe(200);
      const after = JSON.parse(readFileSync(wsFile, "utf8"));
      expect(after.wecomChannels).toBeUndefined();       // 一次性迁移：旧键已移除
      expect(after.channels[0].type).toBe("wecom");       // 新格式带 type 字段
      const min = after.channels.find((c: any) => c.name === "敏频道");
      expect(min.secret).toBe("supersecret12345"); // masked 未覆盖真实值
      expect(min.role).toBe("logbot");              // 名字/角色可改
      const envCh = after.channels.find((c: any) => c.name === "环境变量频道");
      expect(envCh.secretEnv).toBe("WE_COM_IT_ENVCH_SECRET");
      expect(envCh.secret).toBeUndefined();          // env 通道：secret 不落盘
      // 全新频道缺凭据 → 400
      const bad = await save({ channels: [{ name: "新频道", botId: "b3", secret: "", role: "assistant" }] });
      expect(bad.status).toBe(400);
      // 磁盘全文无明文（workspace.json 落盘约束）
      const disk = readFileSync(wsFile, "utf8");
      expect(disk).not.toContain("envsecret6789");
    } finally {
      writeFileSync(wsFile, original);
      delete process.env.WE_COM_IT_ENVCH_SECRET;
      const { setWecomClientFactory } = await import("./channels/wecom-adapter");
      setWecomClientFactory(undefined); // 恢复默认工厂
    }
  }, 30_000);
});

// ============================ CU-2 真机隔离验证（mock Adapter 双频道：delta 重连/状态灯/测试发送/单频道启停）============================
// 验收 ②③④：改 A 频道配置时 B 频道连接不断（同实例保持）；状态灯四态数据可查；测试发送经 pushMessage 可达；
// 单频道启停只动该频道。type:"mock" 频道走真实 save/toggle/manager 链路，不碰真企微。
describe("CU-2：真机隔离验证（mock Adapter 双频道实例）", () => {
  const wsFile = join(ISO, "projects", "demo", "workspace.json");
  const post = (path: string, body_: any) => new Request(`http://x${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body_) });
  const save = (body_: any) => channels.saveChannels(post("/channels/save", body_));
  const toggle = (name: string, enabled: boolean) => channels.toggleChannel(post("/channels/toggle", { name, enabled }));

  test("delta 重连：改 A 频道配置时 B 频道连接不断（同实例）；删除 A 只断 A", async () => {
    const { resetChannelsForTest, channelStatuses, adapterOf, pushToChannel } = await import("./channels/manager");
    resetChannelsForTest();
    const res1 = await save({ channels: [
      { type: "mock", name: "甲频道", role: "assistant", enabled: true },
      { type: "mock", name: "乙频道", role: "assistant", enabled: true },
    ] });
    expect(res1.status).toBe(200);
    const r1 = await res1.json();
    expect([...r1.connected].sort()).toEqual(["乙频道", "甲频道"].sort());
    const A = adapterOf("甲频道") as any; const B = adapterOf("乙频道") as any;
    expect((A as any).status).toBe("connected"); expect((B as any).status).toBe("connected");

    // 只改 A 的角色 → A 重连（新实例），B 保持（同一实例、零断连）——核心验收
    const res2 = await save({ channels: [
      { type: "mock", name: "甲频道", role: "analyst", enabled: true },
      { type: "mock", name: "乙频道", role: "assistant", enabled: true },
    ] });
    const r2 = await res2.json();
    expect(r2.connected).toEqual(["甲频道"]);
    expect(r2.kept).toEqual(["乙频道"]);
    expect(r2.disconnected).toEqual([]);
    expect(adapterOf("乙频道")).toBe(B);            // 同一实例 = 连接没断过
    expect(B.disconnectCount).toBe(0);
    expect(adapterOf("甲频道")!).not.toBe(A);        // A 是新实例
    expect((adapterOf("甲频道") as any).connectCount).toBe(1);

    // 状态灯数据：四态表里两频道都是 connected
    const st = channelStatuses();
    expect(st.甲频道.status).toBe("connected");
    expect(st.乙频道.status).toBe("connected");
    expect(st.甲频道.at).toBeTruthy();

    // 测试发送：pushMessage 主动通道路由到 A 的出站
    await pushToChannel("甲频道", "wr_test", "你好呀");
    expect((adapterOf("甲频道") as any).outbox[0]).toMatchObject({ chatId: "wr_test", text: "你好呀", push: true });
    // 不存在的频道 → 抛错（路由层转 400）
    await pushToChannel("不存在的频道", "c", "t").catch((e) => expect(e.message).toContain("未连接"));

    // 删除 A（配置里不再出现）→ 只断 A，B 保持
    const res3 = await save({ channels: [{ type: "mock", name: "乙频道", role: "assistant", enabled: true }] });
    const r3 = await res3.json();
    expect(r3.disconnected).toEqual(["甲频道"]);
    expect(A.disconnectCount).toBe(1);
    expect(adapterOf("乙频道")).toBe(B);
  }, 30_000);

  test("toggle 单频道启停只影响该频道；GET /channels 双读兼容 + alias 路由可用", async () => {
    const { adapterOf, channelStatuses } = await import("./channels/manager");
    // 前一用例末尾删掉了甲频道：重建双频道作为本用例基线
    await save({ channels: [
      { type: "mock", name: "甲频道", role: "assistant", enabled: true },
      { type: "mock", name: "乙频道", role: "assistant", enabled: true },
    ] });
    const res = await toggle("乙频道", false);
    const r = await res.json();
    expect(r.disconnected).toEqual(["乙频道"]);
    expect(adapterOf("乙频道")).toBeUndefined();
    expect(channelStatuses().乙频道).toBeUndefined();
    expect(adapterOf("甲频道")).toBeDefined(); // 甲不受影响
    const on = await toggle("乙频道", true);
    expect((await on.json()).connected).toEqual(["乙频道"]);
    // 不存在的频道 toggle → 404
    expect((await toggle("幽灵频道", true)).status).toBe(404);
    // GET /channels（新）与 GET /wecom-channels（别名）都可用；mock 频道透传脱敏层无异常
    const { metaRoutes } = await import("./routes/meta");
    const routes = metaRoutes({ currentWorkspace: () => "demo", workspaceFile: () => wsFile, memCfgCurrent: () => null });
    const getRes = await routes["GET /channels"]!({} as Request);
    const body = JSON.stringify(await getRes.json());
    expect(body).toContain("甲频道");
    expect(body).toContain('"type":"mock"');
    const aliasRes = await routes["GET /wecom-channels"]!({} as Request);
    expect(((await aliasRes.json()) as any).channels.length).toBeGreaterThan(0);
  }, 30_000);

  test("wecom 频道 delta：仅改 A 的 secret 时 B 的 FakeClient 不被 disconnect（真 SDK 侧连接保持）", async () => {
    const { setWecomClientFactory } = await import("./channels/wecom-adapter");
    const { resetChannelsForTest } = await import("./channels/manager");
    resetChannelsForTest();
    const clients: any[] = [];
    setWecomClientFactory(() => { const c = new FakeClient(); clients.push(c); return c as any; });
    try {
      await save({ channels: [
        { name: "w甲", botId: "b1", secret: "sk1", role: "assistant", enabled: true },
        { name: "w乙", botId: "b2", secret: "sk2", role: "assistant", enabled: true },
      ] });
      expect(clients.length).toBe(2);
      const clientB = clients[1];
      await save({ channels: [
        { name: "w甲", botId: "b1", secret: "sk1-changed", role: "assistant", enabled: true },
        { name: "w乙", botId: "b2", secret: "sk2", role: "assistant", enabled: true },
      ] });
      expect(clientB.disconnects).toBe(0); // B 的底层 WS 连接没被断过
      expect(clients.length).toBe(3);      // A 换了新 client（重连）
    } finally {
      setWecomClientFactory(undefined);
      resetChannelsForTest(); // 不影响后续用例
    }
  }, 30_000);
});

}
