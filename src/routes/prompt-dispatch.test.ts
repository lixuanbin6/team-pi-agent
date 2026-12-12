// prompt-dispatch.test.ts — G-R1 路由接线：独立会话发消息（POST /prompt）上的 dispatch 三态
// 覆盖：answer→换只读角色直答（runRole 收到路由角色）/ to-ticket→不直答（不跑角色、不写历史，只回建议）
//       ask→不直答（回候选，等人工选）/ 未挂判定器=旧行为 / 插话·斜杠·会话忙不分类（不串线、不打断队列）
// 替身 ag 只实现本路径用到的方法，不启真引擎（对齐 deploy-api.test 的路由层替身单测口径）。
import { describe, expect, test, afterAll } from "bun:test";
import { agentRoutes } from "./agent";
import { createConv, getConv } from "../core/conv-store";
import { loadHist, appendHist } from "../core/history";
import type { DispatchDecision } from "../core/dispatch";

const mkSession = () => ({
  agent: { state: { isStreaming: false, model: { provider: "p-test", id: "m-test" } } },
  prompt: async () => {},
  waitForIdle: async () => {},
  steer: async () => {},
}) as any;

/** 替身 ag + 记录 runRole 召唤；over 可覆盖个别方法（如让会话「正忙」） */
function mkAg(over: Record<string, unknown> = {}) {
  const sessions = new Map<string, any>();
  const calls: { id: string; role: string }[] = [];
  const queued: { id: string; text: string }[] = [];
  const ag: any = {
    sessions,
    lastErrorOf: new Map<string, string>(),
    lastPlanOf: new Map<string, string>(),
    sessionPromptedInjected: new Set<string>(),
    pendingAsks: new Map(),
    pendingQueue: () => [],
    isQueuePaused: () => false,
    removeQueued: () => {},
    resumeQueue: () => {},
    enqueueQueued: (_k: string, text: string) => { queued.push({ id: `q-${queued.length}`, text }); },
    drainQueue: () => {},
    runRole: async (id: string, role: string) => { calls.push({ id, role }); if (!sessions.get(`${id}:${role}`)) sessions.set(`${id}:${role}`, mkSession()); },
    withAgentSlot: (_p: string, fn: any) => fn(),
    watchStart: () => {}, watchArm: () => {}, watchStop: () => {},
    maybeCompactBeforeSend: async () => {},
    buildMemoryBlock: async () => "",
    takeMemoryDirty: () => false,
    isGlobalConv: () => true, // 跳过记忆检索/注入（本轮被测对象是路由，不是记忆）
    ekey: (k: string) => k,
    saveAttachment: () => "/tmp/attach.png",
    toImages: () => undefined,
    ...over,
  };
  return { ag, sessions, calls, queued };
}

type Classify = (m: string) => Promise<DispatchDecision>;
const mkDispatch = (d: DispatchDecision | ((m: string) => Promise<DispatchDecision>), seen?: string[]): { classify: Classify } => ({
  classify: async (m: string) => { seen?.push(m); return typeof d === "function" ? d(m) : d; },
});

const convIds: string[] = [];
const newConv = (role: string) => { const c = createConv(role, "proj-test"); convIds.push(c.id); return c; };

afterAll(() => { /* 会话文件落在测试隔离目录（test-preload），无需清理 */ });

const prompt = async (routes: Record<string, any>, body: Record<string, unknown>) => {
  const res: any = await routes["POST /prompt"]!(new Request("http://kernel.test/prompt", { method: "POST", body: JSON.stringify(body) }));
  return (await res.json()) as any;
};

describe("POST /prompt × dispatch（独立会话灰度路由）", () => {
  test("answer：换到路由到的只读角色跑本轮（runRole 收 explorer，非会话原角色 assistant）", async () => {
    const conv = newConv("assistant");
    const { ag, calls } = mkAg();
    const routes = agentRoutes({ ag, dispatch: mkDispatch({ action: "answer", role: "explorer", reason: "查代码即可" }) as any });
    const r = await prompt(routes, { id: conv.id, role: "assistant", message: "这个报错是哪段代码抛的？" });
    expect(calls).toEqual([{ id: conv.id, role: "explorer" }]); // 角色边界由 runRole 生效（工具白名单×cwd）
    expect(r.dispatch).toMatchObject({ action: "answer", role: "explorer", reason: "查代码即可" });
    // 空会话：路由结果落进 conv 角色（刷新后重开仍能看到这轮答案）
    expect(getConv(conv.id)!.role).toBe("explorer");
  });

  test("answer：有内容的会话不改 conv 角色（不把旧线遮掉）", async () => {
    const conv = newConv("assistant");
    appendHist(`${conv.id}:assistant`, "user", "历史里已有的一轮", undefined); // 先有线
    const { ag } = mkAg();
    const routes = agentRoutes({ ag, dispatch: mkDispatch({ action: "answer", role: "explorer", reason: "x" }) as any });
    const r = await prompt(routes, { id: conv.id, role: "assistant", message: "再查一个报错" });
    expect(r.dispatch).toMatchObject({ action: "answer", role: "explorer" });
    expect(getConv(conv.id)!.role).toBe("assistant"); // 会话身份不动
  });

  test("to-ticket：写操作诉求不直答——不跑角色、不写对话历史，只回结构化建议", async () => {
    const conv = newConv("assistant");
    const { ag, calls } = mkAg();
    const routes = agentRoutes({ ag, dispatch: mkDispatch({ action: "to-ticket", role: "developer", reason: "要改码提交" }) as any });
    const r = await prompt(routes, { id: conv.id, role: "assistant", message: "把这个接口改成异步并提交" });
    expect(calls).toEqual([]); // 一个角色的回合都没跑
    expect(r).toMatchObject({ async: false, dispatch: { action: "to-ticket", role: "developer" } });
    expect(loadHist(`${conv.id}:assistant`)).toEqual([]); // 不直答 = 对话历史零写入（上下文随建票带走）
  });

  test("ask：判不准不猜——回候选角色等人工选，不跑角色", async () => {
    const conv = newConv("assistant");
    const { ag, calls } = mkAg();
    const routes = agentRoutes({ ag, dispatch: mkDispatch({ action: "ask", reason: "意图不明", candidates: ["explorer", "analyst"] }) as any });
    const r = await prompt(routes, { id: conv.id, role: "assistant", message: "这个" });
    expect(calls).toEqual([]);
    expect(r.dispatch).toMatchObject({ action: "ask", candidates: ["explorer", "analyst"] });
  });

  test("未挂判定器（灰度关）→ 旧行为：按请求里的角色跑，响应不带 dispatch", async () => {
    const conv = newConv("assistant");
    const { ag, calls } = mkAg();
    const routes = agentRoutes({ ag });
    const r = await prompt(routes, { id: conv.id, role: "assistant", message: "普通闲聊" });
    expect(calls).toEqual([{ id: conv.id, role: "assistant" }]);
    expect(r.dispatch).toBeUndefined();
  });

  test("插话（steer）/ 斜杠命令 / 显式 dispatch:false 一律不分类（不换角色、不打断在同回合语义里的消息）", async () => {
    const conv = newConv("assistant");
    const seen: string[] = [];
    const { ag } = mkAg({ pendingQueue: () => [{ id: "q1", text: "在跑的" }] }); // 有队列 → steer/普通消息都走队列分支
    const routes = agentRoutes({ ag, dispatch: mkDispatch({ action: "answer", role: "explorer", reason: "x" }, seen) as any });
    await prompt(routes, { id: conv.id, role: "assistant", message: "补充一句", steer: true, msgId: "q1" });
    await prompt(routes, { id: conv.id, role: "assistant", message: "/clear" });
    await prompt(routes, { id: conv.id, role: "assistant", message: "这条别分类", dispatch: false });
    expect(seen).toEqual([]);
  });

  test("会话正忙（流式中）→ 不分类，消息按既有队列语义入队（不串线）", async () => {
    const conv = newConv("assistant");
    const seen: string[] = [];
    const { ag, queued } = mkAg({ sessions: new Map(), pendingQueue: () => [] });
    // 让当前会话角色处于流式：预置一个 isStreaming=true 的会话
    const busy = mkSession(); busy.agent.state.isStreaming = true;
    ag.sessions.set(`${conv.id}:assistant`, busy);
    ag.runRole = async (id: string, role: string) => { /* 复用会话，不新建 */ };
    const routes = agentRoutes({ ag, dispatch: mkDispatch({ action: "answer", role: "explorer", reason: "x" }, seen) as any });
    const r = await prompt(routes, { id: conv.id, role: "assistant", message: "再来一条" });
    expect(seen).toEqual([]); // 判都没判
    expect(r.queued).toBe(true);
    expect(queued.map((q) => q.text)).toEqual(["再来一条"]);
  });

  test("工单对话（非 c- 会话）不受路由影响：判定器一次都不调", async () => {
    const seen: string[] = [];
    const { ag, calls } = mkAg();
    // 不需要真工单：picked 阶段 + 显式 role 已足够走到 runRole
    ag.runRole = async (id: string, role: string) => { calls.push({ id, role }); ag.sessions.set(`${id}:${role}`, mkSession()); };
    const routes = agentRoutes({ ag, dispatch: mkDispatch({ action: "answer", role: "explorer", reason: "x" }, seen) as any });
    const r = await prompt(routes, { id: `T-DISP-${Date.now()}`, role: "explorer", message: "工单里说话" });
    expect(seen).toEqual([]);
    expect(r.dispatch).toBeUndefined();
  });
});

// 注：会话/历史文件均落在测试隔离目录（bunfig preload 把 PI_WORKFLOWS_ROOT 指向临时目录），不碰生产台账。
