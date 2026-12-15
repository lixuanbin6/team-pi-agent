import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const repo = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");

test("队列 API 不再 slice 截断消息正文", () => {
  const agent = repo("src/routes/agent.ts");
  const history = repo("src/routes/history.ts");
  const tickets = repo("src/routes/tickets.ts");
  // 旧根因：/prompt 入队响应 slice(0,60)、/queue slice(0,120)、/queue/run slice(0,60)
  // UI 拿半截文本点「插话」会把截断后的内容发进模型
  expect(agent).not.toMatch(/x\.text\.slice\(0,\s*60\)/);
  expect(agent).not.toMatch(/x\.text\.slice\(0,\s*120\)/);
  expect(history).not.toMatch(/x\.text\.slice\(0,\s*120\)/);
  expect(tickets).not.toMatch(/m\.text\.slice\(0,\s*60\)/);
  // 全文字段仍在
  expect(agent).toContain("text: x.text");
  expect(history).toContain("text: x.text");
});

test("队列卡 UI 不再前端截断，且插话用原文", () => {
  const ml = read("./chat/MessageList.tsx");
  expect(ml).not.toContain("qm.text.slice(0, 40)");
  expect(ml).toContain("{qm.text}");
  expect(ml).toContain("queue-txt");
});

test("计划卡不 sticky 不钉屏：本体随流滚动，无顶部 dock", () => {
  const pc = read("./PlanCard.tsx");
  expect(pc).toContain('data-live="1"');
  expect(pc).toContain('aria-live="polite"');
  expect(pc).not.toContain("PlanDock");
  const css = read("../style.css");
  expect(css).not.toMatch(/\.messages > \.plan-card\[data-live\]\{position:sticky/);
  expect(css).not.toContain(".plan-dock");
  expect(css).not.toContain("top:calc(50% - 64px)");
  const ml = read("./chat/MessageList.tsx");
  expect(ml).not.toContain("PlanDock");
  expect(ml).toContain("<PlanCard");
});


test("刷新恢复：Chat/ConvsPage 从 /history plans 字段恢复（kernel 持久化真源）", () => {
  const chat = read("./Chat.tsx");
  const convs = read("./ConvsPage.tsx");
  expect(chat).toContain("restoreFromHistory");
  expect(convs).toContain("restoreFromHistory");
  // 跨回合存活：send 不再清空计划（planStore 无回合级清空调用）
  expect(chat).not.toContain("setPlan(null)");
  expect(convs).not.toContain("setPlan(null)");
});
