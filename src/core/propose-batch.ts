// propose-batch.ts — propose_yunxiao_batch 工具（统一决策阶段三·入口裁决落地）
//
// 背景：旧写窗口物理退出后，agent 会话内没有任何云效写通道；批次记录此前只能经
// POST /decisions 手工创建——导致 agent 起草清单后只能文本确认（无卡、无法兑现）。
// 本工具补齐"提案"入口：只创建冻结清单的决策记录 + 发 ask 帧（批准卡），零执行能力。
// 安全局面不变：会话侧依然没有任何写工具；执行仍走三闸（名单 → approveItems →
// guardedWrite 执行器），批准动作由用户在卡上显式做出（approveItems 含存活/名单/过期/
// 清单四重核验），字句与回答永远不签发授权。
//
// 降级语义（与 ask_user 不同）：提案失败以 isError 返回给 agent（不静默降级）——
// agent 需要知道批准卡没发出去，改用文本告知用户经决策 API 创建。
import { emit } from "./bus";
import { audit } from "./audit";
import { makeAskId } from "./ask-gate";
import { guardedWrite, currentWorkspaceName } from "./decision-gate";
import { createDecisionRecord, serviceNow } from "./decision-store";

const KINDS = new Set(["yunxiao.create", "yunxiao.update"]);
const MAX_ITEMS = 20;

const err = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });

export const createProposeYunxiaoBatchTool = (sessionKey: string) => ({
  name: "propose_yunxiao_batch",
  label: "提交云效批次提案",
  description:
    "凡涉及云效写入——批量创建工单、批量状态流转（如把父任务与全部子任务改为已完成）、字段修改——都必须调用本工具：" +
    "生成结构化批准卡（冻结清单），用户一键批准后由系统逐项执行。合并提交：同一批次内相关的写入合并成一次提案" +
    "（如一个工单族的状态流转=一张卡；同一需求的多个任务创建=一张卡），不要把一个大任务拆成多次弹卡打扰用户。" +
    "典型场景与 payload 示例——创建：{kind:\"yunxiao.create\", title:\"父任务标题\", payload:{subject, description, parentWorkItemId?}}；" +
    "状态流转：{kind:\"yunxiao.update\", title:\"HLKCRM-5200 → 已完成\", payload:{workItemId, status}}（status 可传名称如\"已完成\"或状态 id，流转到已完成时系统自动补当日计划起止）。" +
    "严禁用文本让用户回复「确认创建」等字面确认——文字不会触发任何写入；严禁调用 yunxiao_create_task/yunxiao_update_task（已移除，云效写入唯一路径=批准后的系统执行器）；也不要用 get_work_item 轮询代替流转执行。",
  parameters: {
    type: "object" as const,
    properties: {
      summary: { type: "string", description: "批次摘要（一句话，展示在批准卡与待确认列表）" },
      items: {
        type: "array",
        description: "工单清单（1-20 项，按执行顺序排列）",
        items: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["yunxiao.create", "yunxiao.update"] },
            title: { type: "string" },
            payload: { type: "object" },
          },
          required: ["kind", "title", "payload"],
        },
      },
    },
    required: ["summary", "items"],
  },
  async execute(_id: string, params: { summary: string; items: Array<{ kind: string; title: string; payload: Record<string, unknown> }> }) {
    const items = Array.isArray(params.items) ? params.items : [];
    if (!items.length || items.length > MAX_ITEMS) return err(`items 需为 1-${MAX_ITEMS} 项`);
    const bad = items.find((i) => !i || !KINDS.has(i.kind) || typeof i.title !== "string" || !i.title.trim() || typeof i.payload !== "object" || i.payload === null || Array.isArray(i.payload));
    if (bad) return err("每项需 kind=yunxiao.create|yunxiao.update、title 非空、payload 为对象");
    try {
      const record = guardedWrite(() => createDecisionRecord({
        planVersion: 1,
        workspace: currentWorkspaceName(),
        accountId: "da-kernel", // 提案以系统身份创建；授权归属在批准时由 approve 路由映射真实账号
        origin: { task: "ask", session: sessionKey, step: "propose_batch" },
        source: "web",
        deadlineAt: serviceNow() + 48 * 3600_000,
        items: items.map((i, idx) => ({ itemId: `it-${idx + 1}`, kind: i.kind, title: i.title, payload: i.payload, status: "pending" as const })),
        summary: params.summary.slice(0, 120), // 不记完整自由文本（规格：摘要截断）
      }));
      audit("da-kernel", "decision.propose.batch", record.id, `批次提案：${items.length} 项`);
      emit({ key: sessionKey, type: "ask", id: makeAskId("propose"), event: "new", question: params.summary, options: [], recordId: record.id });
      return {
        content: [{ type: "text" as const, text: `批准卡已生成（记录 ${record.id}），用户批准后系统将按清单逐项执行。你现在停止等待，不要自行写入云效，也不要再用文本征求确认。` }],
        details: { recordId: record.id },
        isError: false,
      };
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      audit("da-kernel", "decision.propose.batch", sessionKey, `提案失败：${msg}`);
      return err(`提案失败：${msg}。请改用文本向用户说明清单，并告知经决策 API（POST /decisions）创建批次。`);
    }
  },
});
