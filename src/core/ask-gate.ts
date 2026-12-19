// ask-gate.ts — ask_user 工具与 pending 应答表（自 core/agent.ts 拆出，PLAN-v12 E 组工程收尾）
// agent 调 ask_user → SSE 推 ask 事件 → UI 右下角弹卡（选项/自定义输入）→ POST /ask 回答 → Promise 落定，agent 继续
// 工具级 ask 闸门（runRole 内的 ask-gate extension factory）共用同一张 pendingAsks 表与计数器。
// 阶段二·任务 5（ask-gate ↔ decision 桥）：ask_user 触发时经 guardedWrite 创建决策记录
// （kind:"question" 形态=items 空，origin:{task:"ask",session,step:"ask_user"}，source:"web"，
// deadlineAt=now+48h，planVersion:0，accountId:"da-kernel"，summary=问题文本截断 120 字符），
// ask 帧 payload 增加 recordId；创建失败（闸未就绪/写异常）→ 降级纯内存 ask——提问永不因
// 决策层故障而失败；POST /ask 侧桥接见 routes/agent.ts（先 submitAnswers 落盘再 resolve）。
import { emit } from "./bus";
import { createDecisionRecord, serviceNow } from "./decision-store";
import { getAgentSlotLease } from "../provider-pool";
import { audit } from "./audit";
import { currentWorkspaceName, guardedWrite } from "./decision-gate";

type AskOptionRec = { label: string; description?: string; preview?: string };
export type AskQuestionRec = {
  question: string;
  header?: string;
  multiSelect?: boolean;
  /** 推荐选项下标（前端高亮 + Enter 快捷采纳） */
  recommended?: number;
  options?: AskOptionRec[];
};
type AskReq = { key: string; question: string; options?: string[]; questions?: AskQuestionRec[]; recordId?: string; deadlineAt?: number; resolve: (v: string) => void; cancel?: (reason: string) => void; expire?: () => void; timer?: NodeJS.Timeout };

// 结构化协议归一（2026-12-17 AskDock 改造）：questions[] 为新形态，question+options 老参数
// 包装成单题——内核只处理归一后的 questions，帧/落盘统一带 questions（question 字段保留作兼容）。
const normalizeAskParams = (params: { question?: string; options?: string[]; questions?: AskQuestionRec[] }):
  { questions: AskQuestionRec[]; question: string } | null => {
  let qs: AskQuestionRec[] = [];
  if (Array.isArray(params?.questions) && params.questions.length > 0) {
    qs = params.questions;
  } else if (typeof params?.question === "string" && params.question.trim()) {
    qs = [{
      question: params.question,
      ...(Array.isArray(params.options) && params.options.length > 0
        ? { options: params.options.map((label) => ({ label })) }
        : {}),
    }];
  }
  if (qs.length === 0) return null;
  const question = qs[0].question; // 兼容字段=第一题文本
  return { questions: qs, question };
};
export const pendingAsks = new Map<string, AskReq>();
let askSeq = 0;
// ask 卡 id 唯一生成：ask_user 工具（前缀 ask）与 ask-gate 工具闸（前缀 askgate）共用一个计数器（原 agent.ts 内联 ++askSeq 搬迁）
export const makeAskId = (prefix: string) => `${prefix}-${Date.now()}-${++askSeq}`;

// ===== CC-5 频道会话（企微）：提问不挂起 =====
/** 频道会话（企微）判定：会话键以 wecom: 开头。频道里用户看不到提问卡，任何挂起式提问都不等待 */
export const isChannelSession = (key: string | undefined): boolean => Boolean(key?.startsWith("wecom:"));
export const CHANNEL_ASK_INLINE_HINT = "当前是企微频道会话，用户看不到提问卡，本次提问不会等待回答。请把需要确认的问题直接写进回复正文并结束本轮，用户会在下一条消息里回答。";
export const CHANNEL_ASK_DENIED_HINT = "当前是企微频道会话，无法弹卡授权工具调用，本次调用按拒绝处理。请停止该操作，把需要用户确认的内容写进回复正文。";
export const CHANNEL_ASK_STOP_HINT = "当前是企微频道会话，无法弹卡授权。同一调用已连续失败，停止重试，向用户汇报当前进展、卡点和需要用户确认的问题。";

// 决策记录创建（ask 桥，任务 5）：workspace 取决策写闸当前持有者（与锁同源；kernel 启动即以
// getCurrentWorkspace() 领取）。任何失败（gateReady false / 落盘异常）→ undefined = 降级纯内存
// ask：帧无 recordId、不写盘，提问流程零感知（全局约束：创建失败降级，不阻塞提问）。
const createAskRecord = (sessionKey: string, question: string, questions?: AskQuestionRec[]): { id: string; deadlineAt: number } | undefined => {
  try {
    const rec = guardedWrite(() => createDecisionRecord({
      planVersion: 0,
      workspace: currentWorkspaceName(),
      accountId: "da-kernel",
      origin: { task: "ask", session: sessionKey, step: "ask_user" },
      source: "web",
      deadlineAt: serviceNow() + 48 * 3600_000,
      items: [], // kind:"question" 记录形态（decision-board 判读：items 空 = question）
      summary: question.slice(0, 120), // 控制者必带项：截断至 120 字符，不记完整自由文本
      // 结构化问题体落盘（AskDock 改造）：刷新/重启后卡片仍能渲染完整选项，不再依赖实时帧
      ...(questions ? { ask: { questions } } : {}),
    }));
    return { id: rec.id, deadlineAt: rec.deadlineAt }; // deadline 供过期释放等待（C4）
  } catch {
    return undefined; // 降级：纯内存 ask，无 recordId
  }
};


// 频率熔断（2026-12-17 事故：模型把 ask_user 当播报通道，10 秒一弹、5 分钟 10 次）：
// 每会话滚动 5 分钟窗口计数，超过上限后 ask_user 直接 isError 拒绝——提示模型改用普通文字输出。
// 上限 env 可调（TEAM_PI_ASK_RATE_LIMIT，默认 5）；正常提问决策远低于此频率。
const askRateWindow: Map<string, number[]> = new Map();
/** 仅供测试复位频率窗口（test-only，生产禁用） */
export const __resetAskRateForTest = () => askRateWindow.clear();
const ASK_RATE_LIMIT = Number(process.env.TEAM_PI_ASK_RATE_LIMIT) || 5;
const ASK_RATE_WINDOW_MS = 5 * 60_000;
const askRateExceeded = (sessionKey: string): boolean => {
  const now = Date.now();
  const arr = (askRateWindow.get(sessionKey) ?? []).filter((t) => now - t < ASK_RATE_WINDOW_MS);
  arr.push(now);
  askRateWindow.set(sessionKey, arr);
  return arr.length > ASK_RATE_LIMIT;
};

export const createAskUserTool = (
  sessionKey: string,
  hooks?: { onWaitEnter?: () => void; onWaitExit?: () => void }, // C2：装配层注入（watchdog 等待人工输入态）
) => ({
  name: "ask_user",
  label: "询问用户",
  // C3 前置裁决：sequential = SDK 同轮工具整批转串行（agent-loop.js:374）——
  // 防同轮并行工具共享租约陷阱：ask_user 挂起 suspend 让槽时，同轮不得还有并行工具在跑。
  executionMode: "sequential" as const,
  description: "仅在答案会改变你下一步行为时调用（方案二选一、口径歧义、方案批准）。禁止用它做进度播报或确认在场——『是否了解进度』『收到吗』这类不需要用户决策的问题一律不调，把进度写成普通文字继续干活。同一执行循环最多 1 次澄清提问；执行过程中的逐步确认不需要（方案已批准=已授权执行）。一次只问一个问题。无答题时限；会话停止会收到取消提示。",
  parameters: {
    type: "object" as const,
    properties: {
      question: { type: "string", description: "（兼容形态）要问的单个问题；与新 questions 二选一" },
      options: { type: "array", items: { type: "string" }, description: "（兼容形态）候选项文本；优先用 questions" },
      questions: {
        type: "array",
        description: "结构化问题（1-4 个，推荐形态）：每题可带选项 label/description/preview 与 recommended 推荐项下标",
        items: {
          type: "object",
          properties: {
            question: { type: "string", description: "完整问题文本" },
            header: { type: "string", description: "chip 短标签，≤16 字符" },
            multiSelect: { type: "boolean", description: "是否多选，默认 false" },
            recommended: { type: "number", description: "推荐选项下标（你有倾向时填，用户可一键采纳）" },
            options: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  label: { type: "string", description: "选项标识（1-5 词）" },
                  description: { type: "string", description: "取舍说明" },
                  preview: { type: "string", description: "可选 markdown 预览（代码片段等）" },
                },
                required: ["label"],
              },
            },
          },
          required: ["question"],
        },
      },
    },
  },
  async execute(_id: string, params: { question: string; options?: string[]; questions?: AskQuestionRec[] }, signal?: AbortSignal) {
    // CC-5 频道会话分流（放在最前：早于占位问题校验、askId 生成、决策记录创建）——频道里用户看不到提问卡，
    // 挂起等人应答会让企微会话永久 busy、后续消息全部排队。不建卡、不落决策记录、不进 pending 表：
    // 直接把提示返回给模型（isError 不为真），让它把问题写进回复正文，用户在下一条消息里回答。
    if (isChannelSession(sessionKey)) return { content: [{ type: "text", text: CHANNEL_ASK_INLINE_HINT }], details: { question: params.question ?? null, questions: params.questions ?? null } };
    const askId = makeAskId("ask");
    // 2026-12-17 事故：模型把占位词当问题发来（question:"placeholder"），弹了一张空问题的卡。
    // 拒绝占位/空问题：不建卡不落盘，isError 让模型改成真正的问题再来。
    // 判定（2026-12-17 两轮事故：placeholder、placeholder2）：以占位词开头的短串（≤24 字符）都拒——
    // 真正的问题必然有实际内容，长串即便误含 placeholder 前缀也放行（描述性文字不是占位调用）。
    // 结构化归一：questions[] 新形态 / question+options 老形态 → 统一 questions
    const norm = normalizeAskParams(params ?? {});
    if (!norm) {
      return { content: [{ type: "text", text: "ask_user 需要至少一个问题：传 questions[]（推荐）或 question 字符串，两者都没有无法提问。" }], details: {}, isError: true };
    }
    // 2026-12-17 事故：模型把占位词当问题发来（question:"placeholder"），弹了一张空问题的卡。
    // 拒绝占位/空问题：不建卡不落盘，isError 让模型改成真正的问题再来。
    // 判定（两轮事故：placeholder、placeholder2）：以占位词开头的短串（≤24 字符）都拒——
    // 真正的问题必然有实际内容，长串即便误含 placeholder 前缀也放行（描述性文字不是占位调用）。
    // questions 形态：任一子问题占位即整次拒绝（半真半假的提问一样会弹空卡）。
    for (const q of norm.questions) {
      const t = typeof q?.question === "string" ? q.question.trim() : "";
      if (!t || (t.length <= 24 && /^(placeholder|todo|tbd|待补充|待定|xxx|fixme)[\s\d_\-a-zA-Z]*/i.test(t))) {
        return { content: [{ type: "text", text: "question 不能是空或占位文字（如 placeholder）：请把真正要问用户的问题写进去，再调用 ask_user。" }], details: {}, isError: true };
      }
    }
    const { questions, question } = norm;
    // 频率熔断：本会话 5 分钟内已超过上限次 ask_user——提问通道关闭，进度用普通文字输出
    if (askRateExceeded(sessionKey)) {
      return { content: [{ type: "text", text: `本会话 5 分钟内 ask_user 已超过 ${ASK_RATE_LIMIT} 次，提问通道已暂时关闭（防刷屏）。你接下来的内容直接作为普通文字回复输出即可，不要再调用 ask_user；若确有关键决策需要用户拍板，用一句话清晰陈述并等待用户下一条消息。窗口滑动 5 分钟后自动恢复。` }], details: { rateLimited: true }, isError: true };
    }
    // 批 1（C1）：已中止回合不建卡不落盘——直接取消落定
    if (signal?.aborted) {
      return { content: [{ type: "text", text: "会话已停止，本次提问取消（记录未创建）" }], details: { cancelled: true }, isError: false };
    }
    // 决策落盘（任务 5）：先建记录再发帧，帧/表携带 recordId；失败降级 undefined（纯内存 ask）
    const rec = createAskRecord(sessionKey, question, questions);
    const recordId = rec?.id;
    const deadlineAt = rec?.deadlineAt;
    // A 期语义对齐：去掉 90 秒硬超时（wa 契约）——内核无限等待，直至：
    //   ①被回答（POST /ask 或决策 API 反向桥 resolveAskByRecordId）
    //   ②48h 过期（C4：expirePendingAsks 落定"提问已过期"）
    //   ③会话暂停/停止（pauseAsksOf / abort signal → 取消语义，记录保持待答可补答）
    // settle 幂等（批 1·C1）：首个到达者生效——迟到回答/迟到 abort 不覆盖已有结果。
    const lease = getAgentSlotLease(); // C3：当前回合的槽位租约（ALS 传播；降级路径无租约=纯内存 ask 同样无槽）
    return new Promise((resolve) => {
      let settled = false;
      const settle = async (text: string, flags: { cancelled?: boolean; expired?: boolean } = {}) => {
        if (settled) return;
        settled = true;
        hooks?.onWaitExit?.(); // C2：任何出口（回答/取消/过期/中止）都退出等待态，看门狗恢复预算
        signal?.removeEventListener("abort", onAbort);
        // C3：回答后 agent 要继续模型推理——先把挂起时让出的槽位取回来（必要时 FIFO 等待），
        // 再把答案交给 agent。取消/过期/中止路径回合即将结束，槽位由外层 finally 归还，不重取。
        if (!flags.cancelled && !flags.expired) await lease?.resume();
        resolve({ content: [{ type: "text", text }], details: { ...(flags.cancelled ? { cancelled: true } : {}), ...(flags.expired ? { expired: true } : {}) }, isError: false });
      };
      const onAbort = () => {
        pendingAsks.delete(askId); // 条目摘除（C1：停止链路清理）；记录保持待答可补答
        settle("会话已停止，本次提问取消（记录保持待答，可稍后在待确认列表补答）", { cancelled: true });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      pendingAsks.set(askId, { key: sessionKey, question, options: params.options, questions, recordId, deadlineAt,
        resolve: (v: string) => settle(`用户回答：${v}`),
        cancel: (reason: string) => settle(`${reason}（本次提问取消，记录保持待答）`, { cancelled: true }),
        expire: () => settle("提问已过期（48 小时未回答），本次等待结束——可经待确认列表补答或重新发起", { expired: true }) });
      emit({ key: sessionKey, type: "ask", id: askId, event: "new", question, questions, options: params.options ?? [], ...(recordId ? { recordId } : {}) });
      hooks?.onWaitEnter?.(); // C2：挂起即进入"等待人工输入"，看门狗跳过无进展判死
      lease?.suspend(); // C3：挂起期间释放模型并发槽（容量让给其他会话）
    });
  },
});

// resolveAskByRecordId — recordId 反向桥（A 期任务 1）：决策 API 回答问题类记录时，
// 同步 resolve 挂起的 agent Promise（“用户回答：…“ 契约与 /ask 一致）。跨重启场景无
// 挂起 promise → false（答案已在盘上，恢复会话读取）；命中并 resolve → true。
export const resolveAskByRecordId = (recordId: string, answer: string): boolean => {
  for (const [askId, req] of pendingAsks) {
    if (req.recordId !== recordId) continue;
    pendingAsks.delete(askId);
    req.resolve(answer);
    return true;
  }
  return false;
};

// pauseAsksOf — 指定会话的全部 pending ask 暂停（统一决策阶段一·任务 5）：遍历 pendingAsks，
// 匹配 key 即 clearTimeout（释放运行资源，进程可自然退出，无遗留 timer）+ resolve(暂停提示)
// + delete。被暂停的等待 Promise 以暂停提示落定，agent 停止等待而非继续假设；
// 恢复不在本层——由 decision-resume 的唯一领取者路径接管。遍历中 delete 对 Map 迭代安全。
// 返回清理条数（计划接口钉死 number，终审修复恢复 return count）。
export const pauseAsksOf = (sessionKey: string, pauseText: string): number => {
  let cleared = 0;
  for (const [askId, req] of pendingAsks) {
    if (req.key !== sessionKey) continue;
    clearTimeout(req.timer);
    pendingAsks.delete(askId);
    // 批 1（C1）：优先取消语义（cancelled:true，区别于用户回答）；旧条目无 cancel 时回落 resolve
    if (req.cancel) req.cancel(pauseText); else req.resolve(pauseText);
    cleared++;
  }
  return cleared;
};

// expirePendingAsks — 过期释放等待（C4）：deadlineAt 已过且未 answered/cancelled 的挂起提问，
// 落定为"提问已过期"（agent 收到后停止汇报；决策记录转 expired 态，可经待确认列表重新发起）。
// 由 kernel 60s tick 调用（传 serviceNow()）；now 缺省用 Date.now()。返回本批过期 id 列表。
export function expirePendingAsks(now: number = Date.now()): string[] {
  const expired: string[] = [];
  for (const [askId, req] of pendingAsks) {
    if (typeof req.deadlineAt !== "number" || now <= req.deadlineAt) continue;
    pendingAsks.delete(askId);
    if (req.expire) req.expire(); else req.resolve("提问已过期（48 小时未回答），本次等待结束");
    audit("da-kernel", "ask.expire", req.recordId ?? askId);
    emit({ key: req.key, type: "ask", id: askId, event: "expired", expired: true });
    expired.push(req.recordId ?? askId);
  }
  return expired;
}
