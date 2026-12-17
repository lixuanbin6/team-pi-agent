// ask-protocol.ts — 结构化提问协议的纯函数层（2026-12-17 AskDock 一次到位改造）。
// 对齐 Wa-PiAgent store/ask 的草稿模型：initDrafts/patchPickOption/patchPickOther/buildReply，
// 叠加我们的增量：recommended 推荐项、per-question notes、多问文本格式化。
// 纯函数无副作用，组件只持有草稿；提交、取消及批准由列表（AskList）接线。

export interface AskOptionView {
  label: string;
  description?: string;
  preview?: string;
}

export interface AskQuestionView {
  question: string;
  header?: string;
  multiSelect?: boolean;
  /** 推荐选项下标（前端高亮徽标 + Enter 快捷采纳） */
  recommended?: number;
  options?: AskOptionView[];
}

/** 单题草稿：选中项 / 「其他」模式与自由文本 / 备注。与 wa AskDraft 同构，多一个 notes。 */
export interface AskDraft {
  selected: string[];
  other: boolean;
  text: string;
  notes: string;
}

export type AskDrafts = Record<number, AskDraft>;

export const initDrafts = (questions: AskQuestionView[]): AskDrafts =>
  Object.fromEntries(questions.map((_, i) => [i, { selected: [], other: false, text: "", notes: "" }]));

/** 「其他」模式切换：普通选项的选中保留，切回可恢复（wa patchPickOther 同语义）。 */
export const patchPickOther = (d: AskDraft): AskDraft => ({ ...d, other: true });

/** 选普通选项：单选替换、多选叠加；「其他」模式下点选 → 切回 option 模式且保留既有选中
 *  （wa 同语义：「其他」文字保留，切回可恢复）。 */
export const patchPickOption = (d: AskDraft, label: string, multi: boolean): AskDraft => {
  const selected = new Set(d.selected);
  if (multi) {
    if (selected.has(label)) selected.delete(label);
    else selected.add(label);
  } else {
    selected.clear();
    selected.add(label);
  }
  return { ...d, selected: [...selected], other: false };
};

/** 草稿 → 可提交答案；未答完返回 null（wa buildReplyFromDraft 同语义）。
 *  返回形态保持我们内核的字符串契约（工具闸依赖精确字面量）：
 *  单题=答案文本；多题=每题「问题：答案」多行拼接；notes 附加在对应题答案后。 */
export const buildReplyFromDraft = (
  questions: AskQuestionView[],
  drafts: AskDrafts,
): string | null => {
  const parts: string[] = [];
  for (let i = 0; i < questions.length; i++) {
    const d = drafts[i];
    if (!d) return null;
    const main = d.other ? d.text.trim() : d.selected.filter(Boolean).join("、");
    if (!main) return null;
    const q = questions[i];
    const body = d.notes.trim() ? `${main}（备注：${d.notes.trim()}）` : main;
    parts.push(questions.length === 1 ? body : `Q${i + 1}·${q.question}：${body}`);
  }
  return parts.join("\n");
};

/** 是否已答完全部题（QuickBar ✓ 按钮 / 卡片提交键点亮判定）。 */
export const allAnswered = (questions: AskQuestionView[], drafts: AskDrafts): boolean =>
  questions.length > 0 && buildReplyFromDraft(questions, drafts) !== null;

/** 兼容归一：questions 与单题 fallback 的 options 都可能是 string[]（旧形态）→ 统一 {label} 对象。 */
export const asQuestions = (
  questions: AskQuestionView[] | undefined,
  fallbackQuestion: string,
  fallbackOptions: Array<string | { label: string; description?: string }>,
  fallbackMulti?: boolean,
): AskQuestionView[] => {
  const normOptions = (opts: AskQuestionView["options"]): AskOptionView[] | undefined =>
    opts?.length ? opts.map((o) => (typeof o === "string" ? { label: o } : o)) : undefined;
  if (questions?.length) {
    return questions.map((q) => ({ ...q, options: normOptions(q.options as AskQuestionView["options"]) }));
  }
  const options = normOptions(fallbackOptions as AskQuestionView["options"]);
  return [{ question: fallbackQuestion, ...(options ? { options } : {}), ...(fallbackMulti ? { multiSelect: true } : {}) }];
};
