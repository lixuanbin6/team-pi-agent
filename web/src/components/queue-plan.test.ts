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

test("计划卡本体不 sticky 钉屏；顶部紧凑 dock 接管进度可见性", () => {
  const pc = read("./PlanCard.tsx");
  expect(pc).toContain('data-live="1"');
  expect(pc).toContain("PlanDock");
  expect(pc).toContain('aria-live="polite"');
  const css = read("../style.css");
  // 旧根因：大卡 sticky 钉在可视区中间，滚动下拉盖住正文
  expect(css).not.toMatch(/\.messages > \.plan-card\[data-live\]\{position:sticky/);
  expect(css).not.toContain("top:calc(50% - 64px)");
  expect(css).toMatch(/\.plan-dock\{[^}]*position:sticky/);
  const ml = read("./chat/MessageList.tsx");
  expect(ml).toContain("PlanDock");
  expect(ml).toContain("plan-anchor");
});

test("刷新恢复：Chat/ConvsPage 从 streaming 正文补抽计划", () => {
  const chat = read("./Chat.tsx");
  const convs = read("./ConvsPage.tsx");
  expect(chat).toContain("planFromHistoryStream");
  expect(convs).toContain("planFromHistoryStream");
});
