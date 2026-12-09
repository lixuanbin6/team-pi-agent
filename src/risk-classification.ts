// risk-classification.ts — 风险票定性结论的解析与修码指令生成（纯函数，可单测）
//
// 背景（生产实抓）：提示词要求「报告第一行写 CLASSIFICATION」，但 HLKCRM-5020 的报告把它写在了
// 第 33 行（## ④ 定性 一节里），聊天回复开头是「四步闭环完成，报告 v4 已写入两处」。
// 看板定性闸门此前靠 art.text.match(/CLASSIFICATION:…/) 全文搜——碰巧能用：报告一超长、
// 产物 reply 截断（6000 字上限）、或模型换个措辞，匹配就落空，闸门直接报
// 「未找到定性报告的 CLASSIFICATION 行」，人只能去 riskbot 对话里人工翻。
//
// 现在：execStage 落产物时用 parseClassification 解析（全文搜，含中文冒号兼容），写入
// artifact.classification 结构化字段；看板闸门优先读字段，这里的全文搜索降级为兜底。

export type RiskClassification = "INDEX" | "CODE" | "BOTH" | "INCONCLUSIVE";
const VALID: RiskClassification[] = ["INDEX", "CODE", "BOTH", "INCONCLUSIVE"];

/**
 * 从文本中解析定性结论。严格匹配枚举值（INDEX/CODE/BOTH/INCONCLUSIVE，大小写不敏感），
 * 兼容中文冒号「CLASSIFICATION：CODE」；找不到或值不在枚举内返回 null。
 * 故意不匹配任意「CLASSIFICATION: xxx」——拼错的值（如 CODE_ONLY）必须返回 null 而不是猜。
 */
export function parseClassification(text: string | null | undefined): RiskClassification | null {
  if (!text) return null;
  // 值后不能紧跟字母/数字/下划线：CLASSIFICATION: CODE_ONLY 必须整体拒绝，而不是贪婪匹配出 CODE
  const m = /CLASSIFICATION\s*[:：]\s*([A-Za-z]+)(?![\w])/i.exec(text);
  if (!m) return null;
  const upper = m[1].toUpperCase() as RiskClassification;
  return VALID.includes(upper) ? upper : null;
}

/** 修码注入文案：给 developer 的首条指令。报告路径引用优先于内联摘要——报告可能超长，读原文。 */
export function buildFixLoopPrompt(input: {
  id: string;
  classification: RiskClassification | null;
  reportPath?: string;
  reportExcerpt?: string;
}): string {
  const cls = input.classification ?? "INCONCLUSIVE";
  const where = input.reportPath
    ? `定性报告：${input.reportPath}（先 read 全文，修复清单和证据都在里面）`
    : `定性报告摘要：\n${(input.reportExcerpt ?? "").slice(0, 1200)}`;
  return [
    `【自动注入】工单 ${input.id} 定性结论：${cls}（风险项修复循环）。`,
    where,
    "任务：按报告中的修复清单修码。",
    "约定：",
    "- 在当前 worktree 建 hotfix 分支：hotfix/<修复要点英文>_lixb（不拼工单号，要点取自定性结论的英文短语）",
    "- CLASSIFICATION 为 INDEX 时本不该进入修码（那是 DBA 执行索引的路径）——若收到此指令请停止并回报",
    "- 修完提交后回复摘要，人会在看板上推进 done 走修复复查（riskbot 自动对比前后指标）",
  ].join("\n");
}
