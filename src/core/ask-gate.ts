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
import { currentWorkspaceName, guardedWrite } from "./decision-gate";

type AskReq = { key: string; question: string; options?: string[]; recordId?: string; resolve: (v: string) => void; timer: NodeJS.Timeout };
export const pendingAsks = new Map<string, AskReq>();
let askSeq = 0;
// ask 卡 id 唯一生成：ask_user 工具（前缀 ask）与 ask-gate 工具闸（前缀 askgate）共用一个计数器（原 agent.ts 内联 ++askSeq 搬迁）
export const makeAskId = (prefix: string) => `${prefix}-${Date.now()}-${++askSeq}`;

// 决策记录创建（ask 桥，任务 5）：workspace 取决策写闸当前持有者（与锁同源；kernel 启动即以
// getCurrentWorkspace() 领取）。任何失败（gateReady false / 落盘异常）→ undefined = 降级纯内存
// ask：帧无 recordId、不写盘，提问流程零感知（全局约束：创建失败降级，不阻塞提问）。
const createAskRecord = (sessionKey: string, question: string): string | undefined => {
  try {
    return guardedWrite(() => createDecisionRecord({
      planVersion: 0,
      workspace: currentWorkspaceName(),
      accountId: "da-kernel",
      origin: { task: "ask", session: sessionKey, step: "ask_user" },
      source: "web",
      deadlineAt: serviceNow() + 48 * 3600_000,
      items: [], // kind:"question" 记录形态（decision-board 判读：items 空 = question）
      summary: question.slice(0, 120), // 控制者必带项：截断至 120 字符，不记完整自由文本
    })).id;
  } catch {
    return undefined; // 降级：纯内存 ask，无 recordId
  }
};

export const createAskUserTool = (sessionKey: string) => ({
  name: "ask_user",
  label: "询问用户",
  description: "需要用户拍板时调用（方案二选一、歧义澄清、确认执行）。把问题与候选项说清；一次只问一个问题。用户答案会作为工具结果返回；无人应答 90 秒则返回超时提示，此时停止等待，把问题写成文字让用户回复。",
  parameters: {
    type: "object" as const,
    properties: {
      question: { type: "string", description: "要问的问题（具体、可直接回答）" },
      options: { type: "array", items: { type: "string" }, description: "候选项（1-4 个，可省略=自由输入）" },
    },
    required: ["question"],
  },
  async execute(_id: string, params: { question: string; options?: string[] }) {
    const askId = makeAskId("ask");
    // 决策落盘（任务 5）：先建记录再发帧，帧/表携带 recordId；失败降级 undefined（纯内存 ask）
    const recordId = createAskRecord(sessionKey, params.question);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pendingAsks.delete(askId)) emit({ key: sessionKey, type: "ask", id: askId, event: "expired" });
        // 超时不当拒绝或同意：决策记录保持待答（不随超时取消），答案可后续经决策列表补交
        resolve({ content: [{ type: "text", text: "[无人应答，已超时] 不要继续假设——把这个问题作为普通文字发给用户，等下一轮用户回复。" }], details: {}, isError: false });
      }, 90_000);
      pendingAsks.set(askId, { key: sessionKey, question: params.question, options: params.options, recordId, resolve: (v: string) => resolve({ content: [{ type: "text", text: `用户回答：${v}` }], details: {}, isError: false }), timer });
      emit({ key: sessionKey, type: "ask", id: askId, event: "new", question: params.question, options: params.options ?? [], ...(recordId ? { recordId } : {}) });
    });
  },
});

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
    req.resolve(pauseText);
    cleared++;
  }
  return cleared;
};
