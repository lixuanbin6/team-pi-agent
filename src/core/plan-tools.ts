// plan-tools.ts — set_plan / update_step 模型工具（形状照 ask-gate；io 可注入便于测试）
// 进度真相来源：模型显式调用工具上报；帧 payload 为结构化 Plan（前端按 updatedAt 单调合并）。
import { ekey } from "./history";
import { getPlanState, setPlan, updateStep, type Plan, type StepStatus } from "./plan-store";

type PlanIO = {
  getPlanState: typeof getPlanState;
  setPlan: typeof setPlan;
  updateStep: typeof updateStep;
};
const defaultIO: PlanIO = { getPlanState, setPlan, updateStep };

const STEP_STATUSES: StepStatus[] = ["pending", "doing", "done", "failed"];

const ok = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: false });
const err = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });

export function createPlanTools(key: string, emit: (frame: object) => void, io: PlanIO = defaultIO) {
  return [
    {
      name: "set_plan",
      label: "创建计划",
      description:
        "创建或更新当前任务的结构化计划（对话里的计划卡）：标题 + 步骤文本数组。会取代现有计划（未完成的旧计划按真实状态归档）；步骤按执行顺序排列。",
      parameters: {
        type: "object" as const,
        properties: {
          title: { type: "string", description: "一句话任务名" },
          steps: { type: "array", items: { type: "string" }, minItems: 1, description: "步骤文本列表（按执行顺序，至少 1 项）" },
        },
        required: ["title", "steps"],
      },
      async execute(_id: string, params: { title?: string; steps?: string[] }) {
        const title = typeof params?.title === "string" ? params.title.trim() : "";
        const steps = Array.isArray(params?.steps)
          ? params.steps.filter((s): s is string => typeof s === "string" && !!s.trim()).map((s) => s.trim())
          : [];
        if (!title || !steps.length) return err("set_plan 需要非空 title 与至少 1 项 steps。");
        try {
          const plan: Plan = io.setPlan(key, title, steps);
          emit({ key: ekey(key), type: "plan", plan });
          return ok(`计划已创建：${plan.title}（${plan.steps.length} 步）。每步开始/完成/失败时用 update_step 上报真实状态。`);
        } catch (e: any) { return err(`set_plan 失败：${e?.message ?? e}（历史文件可能损坏，需人工恢复）`); }
      },
    },
    {
      name: "update_step",
      label: "上报步骤状态",
      description:
        "上报计划某一步的真实状态：pending（待办）/doing（进行中）/done（完成）/failed（失败）。n 从 1 开始；每步状态变化时调用，不夸大、不补报。",
      parameters: {
        type: "object" as const,
        properties: {
          n: { type: "integer", minimum: 1, description: "步骤序号（从 1 开始）" },
          status: { type: "string", enum: STEP_STATUSES, description: "该步真实状态" },
        },
        required: ["n", "status"],
      },
      async execute(_id: string, params: { n?: number; status?: string }) {
        const n = typeof params?.n === "number" && Number.isInteger(params.n) ? params.n : 0;
        const status = params?.status as StepStatus | undefined;
        if (!n || !status || !STEP_STATUSES.includes(status)) {
          return err("update_step 需要整数 n（≥1）与 status（pending/doing/done/failed）。");
        }
        try {
          const plan = io.updateStep(key, n, status);
          if (!plan) return err(`更新失败：当前没有进行中的计划，或步骤 ${n} 不存在/已完成不可回退。`);
          emit({ key: ekey(key), type: "plan", plan });
          const done = plan.steps.filter((s) => s.status === "done").length;
          return ok(`步骤 ${n} → ${status}（${done}/${plan.steps.length}）。`);
        } catch (e: any) { return err(`update_step 失败：${e?.message ?? e}（历史文件可能损坏，需人工恢复）`); }
      },
    },
  ];
}
