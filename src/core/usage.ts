// usage.ts — 单轮成本采样（v7-O3）（自 core/agent.ts 拆出，PLAN-v12 E 组工程收尾）
// pi SDK 字段名不统一（input/inputTokens/promptTokens…），全兼容采样；timeAccum（turn 工时）仍由 agent.ts 收尾处理器累计。

export interface LastUsage { model?: string; inTok?: number; outTok?: number; ms?: number }
export const lastUsageOf = new Map<string, LastUsage>();

/**
 * message_end 时的 usage 采样（原 agent.ts 内联块搬迁）。仅在使用量字段存在时调用（调用方守 if (u)）。
 * ms 沿用 prev（回合工时由 agent_end/agent_settled 收尾处回填）。
 */
export function sampleUsage(prev: LastUsage | undefined, message: { provider?: string; model?: string; usage?: any }): LastUsage {
  const u: any = (message as any)?.usage;
  return {
    model: `${message.provider ?? ""}/${message.model ?? ""}`.replace(/^\//, "") || prev?.model,
    inTok: Number(u.input ?? u.inputTokens ?? u.promptTokens ?? prev?.inTok ?? 0) || 0,
    outTok: Number(u.output ?? u.outputTokens ?? u.completionTokens ?? prev?.outTok ?? 0) || 0,
    ms: prev?.ms ?? 0,
  };
}
