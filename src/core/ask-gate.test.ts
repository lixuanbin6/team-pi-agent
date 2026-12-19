// ask-gate.test.ts — ask_user 工具与 pending 应答表（自 core/agent.ts 拆出的 ask-gate.ts 针对性单测）
// SSE 帧捕获经 core/bus listeners；应答走 pendingAsks 表（/ask 路由同款通路）。A 期语义：无答题硬超时（无限等待，暂停/反向桥/回答三出口）。
// 阶段二·任务 5 增补：ask-gate ↔ decision 桥五条断言（创建落盘/帧 recordId//ask 桥接落盘/降级/card-dismissed）
// + summary 截断断言。隔离与固定时钟对齐 decisions.test.ts 惯例（beforeEach 重指临时 DECISION_DIR + 复位写闸 + setClock）。
import { describe, expect, test, afterAll, beforeEach } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pendingAsks, makeAskId, createAskUserTool, pauseAsksOf, resolveAskByRecordId, expirePendingAsks, __resetAskRateForTest, CHANNEL_ASK_INLINE_HINT } from "./ask-gate";
import { listeners, subscribe } from "./bus";
import { DECISION_DIR } from "./paths";
import { loadDecisionRecord, submitAnswers, setClock, serviceNow } from "./decision-store";
import { readAudit } from "./audit";
import { initDecisionGate, gateReady, __resetDecisionGateForTest } from "./decision-gate";
import { agentRoutes } from "../routes/agent";

const frames: any[] = [];
const listener = (data: string) => { frames.push(JSON.parse(data.slice("data: ".length))); };
listeners.add(listener);
afterAll(() => {
  listeners.delete(listener);
  __resetDecisionGateForTest(); // 不把已领取的决策写闸泄漏给后续测试文件
  setClock(() => Date.now()); // 不把冻结时钟泄漏给后续测试文件
});

// ---------- 决策桥隔离与确定性（与 decisions.test.ts 同款） ----------
const NOW = 1_752_000_000_000;
beforeEach(() => {
  process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "ask-gate-dec-"));
  __resetDecisionGateForTest();
  __resetAskRateForTest();
  setClock(() => NOW);
});

describe("makeAskId", () => {
  test("前缀-时间戳-自增序号：同前缀序号递增，不同前缀共享同一计数器", () => {
    const a = makeAskId("ask");
    const b = makeAskId("ask");
    expect(b).not.toBe(a);
    expect(a).toMatch(/^ask-\d+-\d+$/);
    const g1 = makeAskId("askgate");
    const g2 = makeAskId("askgate");
    expect(g1).toMatch(/^askgate-\d+-\d+$/);
    expect(Number(g2.split("-").pop())).toBe(Number(g1.split("-").pop()) + 1);
  });
});

describe("pauseAsksOf", () => {
  test("返回清理条数（计划接口钉死 number）：不存在 key → 0；存在 1 条 → 1", () => {
    expect(pauseAsksOf("no-such-session", "暂停")).toBe(0);
    const timer = setTimeout(() => {}, 60_000);
    pendingAsks.set("ask-pause-1", { key: "s-pause", question: "q", resolve: () => {}, timer });
    expect(pauseAsksOf("s-pause", "暂停")).toBe(1);
    expect(pendingAsks.has("ask-pause-1")).toBe(false);
  });
});


describe("createAskUserTool", () => {
  test("工具形状：name/label/parameters（question/questions 二选一，options 可选）", () => {
    const tool = createAskUserTool("TKT-1:developer");
    expect(tool.name).toBe("ask_user");
    expect(tool.label).toBe("询问用户");
    // 2026-12-17 AskDock 改造：question 不再硬必填（questions[] 结构化形态等价入口），execute 内校验二者必有其一
    expect((tool.parameters as any).required).toBeUndefined();
    expect((tool.parameters as any).properties.options.items).toEqual({ type: "string" });
    expect((tool.parameters as any).properties.questions.items.required).toEqual(["question"]);
    expect((tool.parameters as any).properties.questions.items.properties.recommended.type).toBe("number");
  });
  test("execute：推 ask new 帧 + 落 pendingAsks；应答后 Promise 落定为「用户回答：…」", async () => {
    const tool = createAskUserTool("TKT-1:developer");
    frames.length = 0;
    const pending = tool.execute("call-1", { question: "方案 A 还是 B？", options: ["A", "B"] }) as Promise<any>;
    await Promise.resolve(); // 让 execute 内同步段先跑完（pendingAsks.set + emit）
    const newFrame = frames.find((f) => f.type === "ask" && f.event === "new");
    expect(newFrame).toBeDefined();
    expect(newFrame.key).toBe("TKT-1:developer");
    expect(newFrame.question).toBe("方案 A 还是 B？");
    expect(newFrame.options).toEqual(["A", "B"]);
    const askId = newFrame.id;
    const entry = pendingAsks.get(askId);
    expect(entry?.key).toBe("TKT-1:developer");
    expect(entry?.question).toBe("方案 A 还是 B？");
    entry!.resolve("B"); // 模拟 POST /ask 的回答路径
    const result = await pending;
    expect(result.content[0].text).toContain("用户回答：B");
    expect(result.isError).toBe(false);
    clearTimeout(entry!.timer); // 不等 90s 真定时器
    pendingAsks.delete(askId);
  });
  test("频道会话：ask_user 不建卡、不挂起，立即返回改写回复正文的提示", async () => {
    const before = pendingAsks.size;
    const r: any = await createAskUserTool("wecom:测试频道:u1:assistant").execute("c1", { question: "走哪个方案？" });
    expect(pendingAsks.size).toBe(before);
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toBe(CHANNEL_ASK_INLINE_HINT);
  });
});

// ---------- 阶段二·任务 5：ask-gate ↔ decision 桥 ----------
describe("决策落盘桥（阶段二·任务 5）", () => {
  // POST /ask 只访问 ag.pendingAsks —— 路由替身带真实 pendingAsks 即可（prompt-dispatch.test.ts 同款替身口径）
  const askRoutes = () => agentRoutes({ ag: { pendingAsks } as any });
  const postAsk = (rt: ReturnType<typeof askRoutes>, id: string, answer: unknown) =>
    rt["POST /ask"](new Request("http://kernel.test/ask", { method: "POST", body: JSON.stringify({ id, answer }) }));
  /** 触发一次 ask_user 并返回（帧, pending Promise）；调用方负责清理 pendingAsks 残留 */
  const fireAsk = async (session: string, question: string) => {
    const tool = createAskUserTool(session);
    frames.length = 0;
    const pending = tool.execute(`call-${session}`, { question }) as Promise<any>;
    await Promise.resolve(); // 让 execute 内同步段先跑完（建记录 + pendingAsks.set + emit）
    const newFrame = frames.find((f) => f.type === "ask" && f.event === "new");
    expect(newFrame).toBeDefined();
    return { newFrame, pending };
  };
  const cleanup = (askId: string) => {
    const entry = pendingAsks.get(askId);
    if (entry) { clearTimeout(entry.timer); pendingAsks.delete(askId); entry.resolve("cleanup"); }
  };

  test("①+② ask_user 触发创建 kind:\"question\" 记录（items 空、origin/期限/账号按全局约束）且 ask 帧含 recordId", async () => {
    initDecisionGate("proj-ask");
    const { newFrame, pending } = await fireAsk("TKT-5:developer", "方案 A 还是 B？");
    expect(newFrame.recordId).toMatch(/^dc-\d+$/); // ② ask 帧 payload 含 recordId
    const rec = loadDecisionRecord(newFrame.recordId);
    expect(rec).not.toBeNull(); // ① DECISION_DIR 出现记录
    expect(rec!.items).toEqual([]); // kind:"question" 记录形态（decision-board.test.ts 同款判读：items 空 = question）
    expect(rec!.origin).toEqual({ task: "ask", session: "TKT-5:developer", step: "ask_user" });
    expect(rec!.planVersion).toBe(0);
    expect(rec!.accountId).toBe("da-kernel");
    expect(rec!.source).toBe("web");
    expect(rec!.workspace).toBe("proj-ask");
    expect(rec!.deadlineAt).toBe(NOW + 48 * 3600_000); // deadlineAt = now+48h（固定时钟下精确相等）
    expect(rec!.answers).toBeNull();
    // 控制者必带项：summary = 问题文本（短文本原样，超长截断见下一条）
    expect(rec!.summary).toBe("方案 A 还是 B？");
    // pendingAsks 条目携带 recordId（POST /ask 桥接依此落盘）
    expect(pendingAsks.get(newFrame.id)!.recordId).toBe(newFrame.recordId);
    cleanup(newFrame.id);
    await pending;
  });

  test("summary 截断：超长问题只留前 120 字符（规格：日志/列表不记完整自由文本）", async () => {
    initDecisionGate("proj-ask");
    const { newFrame, pending } = await fireAsk("TKT-5:developer", "问".repeat(300));
    expect(loadDecisionRecord(newFrame.recordId)!.summary).toBe("问".repeat(120));
    cleanup(newFrame.id);
    await pending;
  });

  test("③ POST /ask 带 recordId：答案先落盘（answers by/at/values）再 resolve，agent 契约「用户回答：X」不变", async () => {
    initDecisionGate("proj-ask");
    const { newFrame, pending } = await fireAsk("TKT-5:developer", "用哪个方案？");
    const recordId = newFrame.recordId;
    const piFrames: any[] = [];
    const unsub = subscribe((data: string) => piFrames.push(JSON.parse(data.replace(/^data: /, "").trim())));
    const res = await postAsk(askRoutes(), newFrame.id, "B");
    unsub();
    expect(res.status).toBe(200);
    const rec = loadDecisionRecord(recordId)!;
    expect(rec.answers).toEqual({ by: "user", at: NOW, values: { answer: "B" } });
    const result = await pending;
    expect(result.content[0].text).toContain("用户回答：B"); // resolve 值不变：agent 侧契约保持
    expect(result.isError).toBe(false);
    expect(pendingAsks.has(newFrame.id)).toBe(false); // 应答成功后清理 pending 表
    // 每次成功变更 emit pi:decision（与 decisions 路由同口径，供决策列表实时刷新）
    expect(piFrames.find((f) => f.type === "pi:decision")).toEqual({ type: "pi:decision", id: recordId, state: "answered" });
  });

  test("③c 空答案：记录存真实答案（空串）而非兑底模板，resolve 仍是 NO_ANSWER 模板（落盘与唤醒解耦）", async () => {
    initDecisionGate("proj-ask");
    const { newFrame, pending } = await fireAsk("TKT-5:developer", "用哪个方案？");
    const res = await postAsk(askRoutes(), newFrame.id, ""); // 用户提交空表单（未作答）
    expect(res.status).toBe(200);
    // 记录层存真实答案：没答就是空串——模板文案入库即审计失真（修复循环第 1 轮·重要#1）
    expect(loadDecisionRecord(newFrame.recordId)!.answers!.values).toEqual({ answer: "" });
    // 唤醒层契约不变：agent 仍拿兑底模板继续
    const result = await pending;
    expect(result.content[0].text).toContain("（用户未填写，按你建议的默认方案继续）");
  });

  test("③b 落盘失败：500 不 resolve（pending 条目保留，agent 无限等待——暂停/反向桥/回答均可续），记录保持首答", async () => {
    initDecisionGate("proj-ask");
    const { newFrame, pending } = await fireAsk("TKT-5:developer", "用哪个方案？");
    // 预置异值首答（首个合法提交胜出）→ 本次 /ask 提交冲突 = 落盘失败
    expect(submitAnswers(newFrame.recordId, "web-list", { answer: "别的答案" })).toEqual({ ok: true });
    const res = await postAsk(askRoutes(), newFrame.id, "B");
    expect(res.status).toBe(500);
    expect(((await res.json()) as any).ok).toBe(false);
    // 不 resolve：Promise 不落定（agent 无限等待，不假装成功）；pendingAsks 条目未拆（暂停/反向桥可续）
    const raced = await Promise.race([
      pending.then(() => "resolved"),
      new Promise((r) => setTimeout(() => r("unresolved"), 40)),
    ]);
    expect(raced).toBe("unresolved");
    expect(pendingAsks.has(newFrame.id)).toBe(true);
    // 记录保持首答（不覆盖、不装成功）
    expect(loadDecisionRecord(newFrame.recordId)!.answers!.values).toEqual({ answer: "别的答案" });
    cleanup(newFrame.id);
    await pending;
  });

  test("④ gateReady false：降级纯内存——帧无 recordId、不写任何决策记录、应答照常落定", async () => {
    expect(gateReady()).toBe(false); // beforeEach 已复位写闸，未领取
    const { newFrame, pending } = await fireAsk("TKT-6:developer", "降级了吗？");
    expect(newFrame).toBeDefined(); // 提问照常发出（提问永不因决策层故障而失败）
    expect(newFrame.recordId).toBeUndefined(); // 帧无 recordId
    expect(existsSync(join(DECISION_DIR(), "records"))).toBe(false); // 未写任何决策记录
    const res = await postAsk(askRoutes(), newFrame.id, "C");
    expect(res.status).toBe(200);
    const result = await pending;
    expect(result.content[0].text).toContain("用户回答：C");
    expect(pendingAsks.has(newFrame.id)).toBe(false);
  });

  test("⑤ answer=__cancel__：cancelDecision(user, card-dismissed) 落盘，agent 得未填写兜底文案", async () => {
    initDecisionGate("proj-ask");
    const { newFrame, pending } = await fireAsk("TKT-5:developer", "确认执行？");
    const res = await postAsk(askRoutes(), newFrame.id, "__cancel__");
    expect(res.status).toBe(200);
    const rec = loadDecisionRecord(newFrame.recordId)!;
    expect(rec.cancelled).toEqual({ by: "user", at: NOW, reason: "card-dismissed" });
    expect(rec.answers).toBeNull(); // 关卡=未作答，不写 answers
    const result = await pending;
    // 卡片关闭=未填写：agent 拿到与空答复同款兜底文案（不假设用户同意或拒绝）
    expect(result.content[0].text).toContain("（用户未填写，按你建议的默认方案继续）");
    expect(pendingAsks.has(newFrame.id)).toBe(false);
  });
});


// ===== A 期语义：无答题硬超时 + recordId 反向桥 =====
describe("A 期：askUser 无限等待与反向桥", () => {
  test("①无 90 秒硬超时：挂起 150ms 不自动落定（无限等待）", async () => {
    const tool = createAskUserTool("s-a1");
    let settled = false;
    const p = tool.execute("t", { question: "选哪个？" }).then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 150));
    expect(settled).toBe(false); // 未被自动超时 resolve
    // 清理：暂停语义落定
    const { pauseAsksOf } = await import("./ask-gate");
    pauseAsksOf("s-a1", "[会话暂停] 已停止等待");
    await p;
  });

  test("②recordId 反向桥：resolveAskByRecordId → agent 收到 用户回答：B", async () => {
    initDecisionGate("projA"); // 提案落盘需要写闸就绪（顶层已静态导入）
    const tool = createAskUserTool("s-a2");
    const pending = tool.execute("t", { question: "批准状态流转？" });
    const entry = [...pendingAsks.values()].find((x) => x.key === "s-a2");
    expect(entry?.recordId).toMatch(/^dc-\d+$/);
    expect(resolveAskByRecordId(entry!.recordId!, "B")).toBe(true);
    expect(await pending).toMatchObject({ isError: false });
  });

  test("③反向桥未命中 → false，不误伤", () => {
    expect(resolveAskByRecordId("dc-9999", "x")).toBe(false);
  });

  test("④暂停：pauseAsksOf 让挂起的 ask_user 收到暂停提示", async () => {
    const tool = createAskUserTool("s-a4");
    const pending = tool.execute("t", { question: "q" });
    const { pauseAsksOf } = await import("./ask-gate");
    pauseAsksOf("s-a4", "[会话暂停] 已停止等待");
    const res = await pending as any;
    expect(res.content[0].text).toContain("暂停");
  });
});

// ===== 批 1（C1）：AbortSignal 接入与停止/销毁清理 =====
describe("A 期生命周期：AbortSignal 与清理", () => {
  test("⑤abort 触发：挂起 ask 立即落定为取消（cancelled:true），条目摘除，幂等", async () => {
    const ac = new AbortController();
    const tool = createAskUserTool("s-abort");
    const pending = tool.execute("t", { question: "q" }, ac.signal);
    const entry = [...pendingAsks.values()].find((x) => x.key === "s-abort");
    expect(entry).toBeTruthy();
    ac.abort();
    const res = (await pending) as any;
    expect(res.isError).toBe(false);
    expect(res.details?.cancelled).toBe(true);
    expect(res.content[0].text).toContain("取消");
    expect([...pendingAsks.values()].some((x) => x.key === "s-abort")).toBe(false); // 条目摘除
    // 幂等：迟到回答不再覆盖取消结果
    entry!.resolve("迟到的回答");
    expect(res.content[0].text).toContain("取消"); // 首个 settle（取消）仍生效
  });

  test("⑥已中止的 signal：不创建决策记录、立即取消落定", async () => {
    const ac = new AbortController();
    ac.abort();
    const tool = createAskUserTool("s-abort2");
    const pending = tool.execute("t", { question: "q" }, ac.signal);
    const res = (await pending) as any;
    expect(res.details?.cancelled).toBe(true);
    expect(existsSync(join(DECISION_DIR(), "records"))).toBe(false); // 不建卡
  });

  test("⑦settle 幂等：先回答后 abort，回答仍生效", async () => {
    const ac = new AbortController();
    const tool = createAskUserTool("s-abort3");
    const pending = tool.execute("t", { question: "q" }, ac.signal);
    const entry = [...pendingAsks.values()].find((x) => x.key === "s-abort3");
    entry!.resolve("真正的回答");
    ac.abort(); // 迟到 abort 不覆盖
    const res = (await pending) as any;
    expect(res.content[0].text).toBe("用户回答：真正的回答");
    expect(res.details?.cancelled).toBeUndefined();
  });
});

// ===== 批 2（C4）：过期释放等待 =====
describe("A 期生命周期：过期释放（C4）", () => {
  beforeEach(() => { initDecisionGate("projA"); }); // 提案落盘需要写闸（未就绪时 ask 降级，无 deadline）
  test("⑧未到期不释放；到期落定'提问已过期'+expired 标志+条目摘除+审计", async () => {
    const { setClock } = await import("./decision-store");
    const base = serviceNow();
    setClock(() => base);
    const tool = createAskUserTool("s-c4");
    const pending = tool.execute("t", { question: "q" });
    const entry = [...pendingAsks.values()].find((x) => x.key === "s-c4");
    expect(entry?.deadlineAt).toBe(base + 48 * 3600_000);
    // 未到期：不释放
    const { expirePendingAsks } = await import("./ask-gate");
    expect(expirePendingAsks(base)).toEqual([]);
    await new Promise((r) => setTimeout(r, 10));
    expect([...pendingAsks.values()].some((x) => x.key === "s-c4")).toBe(true);
    // 过期：释放 + agent 收到过期文案 + 记录转 expired
    const expiredIds = expirePendingAsks(base + 49 * 3600_000);
    expect(expiredIds).toContain(entry!.recordId!);
    const res = (await pending) as any;
    expect(res.isError).toBe(false);
    expect(res.details?.expired).toBe(true);
    expect(res.content[0].text).toContain("提问已过期");
    expect(!!loadDecisionRecord(entry!.recordId!)).toBe(true);
    expect(readAudit().some((a) => a.action === "ask.expire" && a.object === entry!.recordId)).toBe(true);
  });

  test("⑨已回答的记录不受过期扫描影响（首答胜出不被过期覆盖）", async () => {
    const { setClock } = await import("./decision-store");
    const base = serviceNow();
    setClock(() => base);
    const tool = createAskUserTool("s-c4b");
    const pending = tool.execute("t", { question: "q" });
    const entry = [...pendingAsks.values()].find((x) => x.key === "s-c4b");
    // 先回答（完整真实路径：落盘 + 反向桥 resolve 并清理条目），再推进时钟越过期限
    expect(submitAnswers(entry!.recordId!, "u1", { answer: "及时回答" })).toEqual({ ok: true });
    expect(resolveAskByRecordId(entry!.recordId!, "及时回答")).toBe(true); // 路由侧清理挂起条目
    expect((await pending) as any).toMatchObject({ isError: false });
    expect(expirePendingAsks(base + 49 * 3600_000)).toEqual([]); // 条目已摘除，无可过期
    expect(loadDecisionRecord(entry!.recordId!)!.answers!.values).toEqual({ answer: "及时回答" });
  });
});

// ===== C2：ask_user 挂起/落定通知看门狗等待态 =====
describe("C2 ask_user 等待态钩子", () => {
  test("挂起触发 onWaitEnter；回答触发 onWaitExit", async () => {
    let enter = 0, exit = 0;
    const tool = createAskUserTool("s-hooks", {
      onWaitEnter: () => { enter++; },
      onWaitExit: () => { exit++; },
    });
    const p = tool.execute("t", { question: "q" });
    expect(enter).toBe(1);
    expect(exit).toBe(0);
    const entry = [...pendingAsks.values()].find((x) => x.key === "s-hooks");
    entry!.resolve("答案");
    await p;
    expect(exit).toBe(1);
  });
});

describe("占位问题拒答（2026-12-17）", () => {
  test("question 为空/placeholder → isError，不建卡不落盘", async () => {
    const tool = createAskUserTool("s-ph");
    const r1 = await tool.execute("t", { question: "placeholder" }, undefined);
    expect((r1 as any).isError).toBe(true);
    const r2 = await tool.execute("t", { question: "  " }, undefined);
    expect((r2 as any).isError).toBe(true);
    expect(existsSync(join(DECISION_DIR(), "records"))).toBe(false);
  });
});

describe("频率熔断（2026-12-17）", () => {
  test("5 分钟内超过 5 次 ask_user → 第 6 次起 isError（提示改文字播报）", async () => {
    const tool = createAskUserTool("s-rate");
    let rejected = 0;
    const pendings: Promise<unknown>[] = [];
    for (let i = 0; i < 7; i++) {
      // 正常路径会无限挂起（无限等待语义）——不 await，收集后统一 pause 清理
      const p = tool.execute("t", { question: `这是第 ${i + 1} 个真实的问题，内容各不相同需要用户决策吗？${i}` }, undefined);
      pendings.push(p);
      // isError 分支同步落定；正常分支保持挂起。给一个微任务让同步段先跑
      await Promise.resolve();
      const early = await Promise.race([p.then(r => [r] as const), new Promise<readonly [unknown] | null>(r => setTimeout(() => r(null), 30))]) as readonly [unknown] | null;
      if (early && (early[0] as { isError?: boolean }).isError) rejected++;
    }
    pauseAsksOf("s-rate", "[清理]");
    await Promise.allSettled(pendings);
    expect(rejected).toBeGreaterThanOrEqual(2); // 第 6、7 次被拒
  });
});

describe("结构化协议 questions[]（2026-12-17 AskDock 一次到位）", () => {
  test("① questions 结构化入参：帧与决策记录均透传 questions（含 recommended/preview/description）", async () => {
    initDecisionGate("proj-struct");
    frames.length = 0;
    const tool = createAskUserTool("TKT-Q1:developer");
    const p = tool.execute("c1", {
      questions: [{
        question: "单测类名用哪个？",
        header: "类名",
        options: [
          { label: "A 名", description: "贴近被测类", preview: "class A {}" },
          { label: "B 名", description: "更短" },
        ],
        recommended: 0,
      }],
    } as any) as Promise<any>;
    await Promise.resolve();
    const frame = frames.find((f) => f.type === "ask" && f.event === "new") as any;
    expect(frame.questions).toHaveLength(1);
    expect(frame.questions[0].recommended).toBe(0);
    expect(frame.questions[0].options[0].preview).toBe("class A {}");
    const rec = loadDecisionRecord(frame.recordId)!;
    expect((rec as any).ask?.questions?.[0]?.question).toBe("单测类名用哪个？");
    pauseAsksOf("TKT-Q1:developer", "[清理]");
    await p;
  });

  test("② 老参数兼容：question+options 字符串包装成单题 questions", async () => {
    initDecisionGate("proj-struct");
    frames.length = 0;
    const tool = createAskUserTool("TKT-Q2:developer");
    const p = tool.execute("c2", { question: "方案 A 还是 B？", options: ["A", "B"] } as any) as Promise<any>;
    await Promise.resolve();
    const frame = frames.find((f) => f.type === "ask" && f.event === "new") as any;
    expect(frame.questions).toHaveLength(1);
    expect(frame.questions[0].options.map((o: any) => o.label)).toEqual(["A", "B"]);
    expect(frame.question).toBe("方案 A 还是 B？"); // 帧向后兼容字段保留
    pauseAsksOf("TKT-Q2:developer", "[清理]");
    await p;
  });

  test("③ questions 任一子问题占位 → 整次拒绝（isError 不建卡）", async () => {
    frames.length = 0;
    const tool = createAskUserTool("TKT-Q3:developer");
    const r = await tool.execute("c3", { questions: [
      { question: "真实的第一问，需要用户拍板？", options: [{ label: "A" }, { label: "B" }] },
      { question: "placeholder" },
    ] } as any, undefined) as any;
    expect(r.isError).toBe(true);
    expect(frames.find((f) => f.type === "ask" && f.event === "new")).toBeUndefined();
  });

  test("④ questions 为空数组 → isError（等价无问题）", async () => {
    const tool = createAskUserTool("TKT-Q4:developer");
    const r = await tool.execute("c4", { questions: [] } as any, undefined) as any;
    expect(r.isError).toBe(true);
  });
});
