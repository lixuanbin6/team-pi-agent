// stage-verdict.ts — 阶段执行结论判定（纯函数，可单测）
// 背景：advance 只在 verdict === "FAIL" 时拦住工单。verdict 为 undefined 会直接推进到下一阶段。
//   reviewer 这一轮模型报错 / 空回复 / 没写 VERDICT 行时，verdict 就是 undefined——
//   两个机器闸门（done: review-pass、testing: test-pass）在失败路径上形同虚设。
// 原则：闸门阶段「没有有效结论」等同于 FAIL。失败必须停在原地并写明原因，不能默认放行。

export interface VerdictInput {
  /** 本轮模型的回复正文 */
  reply: string;
  /** 本轮是否出错（模型报错、重试耗尽、prompt 抛异常等） */
  error?: string;
}

export type VerdictResult =
  | { verdict: "PASS" | "FAIL"; reason?: string }
  | { verdict: undefined; reason?: string };

// 有意保持大小写敏感：这是安全闸门，宁可严不可松。放宽成 /i 会让 "verdict: pass"（小写、
// 可能是模型转述别人的结论而非自己下的判定）也获得放行资格。误判的方向是安全的——
// 写成小写会被判「无有效结论 → FAIL」，工单停在原地，人看一眼就能纠正。
// 只认中文冒号：中英文输入法差异是真实的，且不放松判定强度。
const VERDICT_RE = /VERDICT[:：]\s*(PASS|FAIL)/;

/**
 * 解析回复里的 VERDICT。闸门阶段（gate 为真）下，拿不到有效结论一律判 FAIL。
 * 非闸门阶段不产生 verdict（保持原行为：picked/developing/cased 等不靠 VERDICT 流转）。
 */
export function resolveVerdict(input: VerdictInput, gate: boolean): VerdictResult {
  const reply = (input.reply ?? "").trim();
  const error = (input.error ?? "").trim();

  if (!gate) {
    const m = VERDICT_RE.exec(reply);
    return m ? { verdict: m[1] as "PASS" | "FAIL" } : { verdict: undefined };
  }

  // 闸门阶段：先看有没有出错，再看有没有正文，最后才看 VERDICT 行
  if (error) return { verdict: "FAIL", reason: `本轮执行出错，未产生有效结论：${error}` };
  if (!reply) return { verdict: "FAIL", reason: "本轮没有产生任何回复，未产生有效结论" };

  const m = VERDICT_RE.exec(reply);
  if (!m) return { verdict: "FAIL", reason: "回复中没有 VERDICT: PASS|FAIL 结论行" };
  return { verdict: m[1] as "PASS" | "FAIL" };
}

/** 机器闸的说明文案：追加到产物正文末尾，让人在看报告时知道为什么被判 FAIL */
export function gateFailNote(reason: string): string {
  return `\n\n---\n[机器闸] 未获得有效结论，自动判 FAIL：${reason}。工单停在当前阶段，请修复后重新提交。`;
}

// 前端 done 机器闸的构建证据判定（PLAN-FE-BE-WORKFLOW P1：reviewer 验证纪律按 project.type 参数化的机器层配套）。
// 后端闸要 BUILD SUCCESS + Tests run；前端构建链是 vite/uni —— 成功输出的任一常见形态即可。
// 与后端闸同一原则：不信口供信证据——声称 PASS 但没有任何构建成功输出 → 机器闸降级 FAIL。
export function frontendBuildEvidence(reply: string): boolean {
  return /built in\s*\d|BUILD SUCCESS|构建成功|编译成功|build complete/i.test(reply ?? "");
}
