// v8-P4：PLAN/STEP 行剥离——原 Chat.tsx 顶部私有函数迁出，useStream 与 Chat 共用
const PLAN_LINE = /^\s*(?:\*\*)?\s*(?:PLAN[:：]|STEP \d+\b)/i;
export const stripPlanLiveShared = (buf: string) => {
  const lines = buf.split("\n");
  return lines
    .filter((l, i) => (i < lines.length - 1 ? !PLAN_LINE.test(l) : !/^\s*(?:\*\*)?\s*(?:PLAN|STEP)/i.test(l)))
    .join("\n");
};
