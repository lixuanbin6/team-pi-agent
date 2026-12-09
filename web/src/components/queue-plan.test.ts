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

test("新回合不复用旧计划卡：send 清 plan、轮询不捞历史、hide 只藏当前回合", () => {
  const chat = read("./Chat.tsx");
  const convs = read("./ConvsPage.tsx");
  const ml = read("./chat/MessageList.tsx");
  const pc = read("./PlanCard.tsx");
  // send 时清 plan
  expect(chat).toMatch(/setPlan\(null\).*新回合不复用/);
  expect(convs).toMatch(/setPlan\(null\).*新回合不复用/);
  // 轮询不再捞历史计划
  expect(chat).not.toMatch(/planFromHistoryStream\(d\.msgs/);
  expect(convs).not.toMatch(/planFromHistoryStream\(d\.msgs/);
  // hide 只藏 lastU 之后的 assistant PLAN
  expect(ml).toContain("i > lastU");
  // planFromHistory 只看最后一条 user 之后
  expect(pc).toMatch(/i > lastU/);
  // 内核新回合删 lastPlanOf
  const agentRoute = repo("src/routes/agent.ts");
  const queueCore = repo("src/core/ticket-queue.ts"); // PLAN-v12 E 组：drainQueue 自 core/agent.ts 拆至 ticket-queue.ts，守卫对象随代码走
  expect(agentRoute).toContain("lastPlanOf.delete(key)");
  expect(queueCore).toMatch(/lastPlanOf\.delete\(key\).*排队消息下队/);
});

test("刷新恢复：Chat/ConvsPage 从 streaming 正文补抽计划", () => {
  const chat = read("./Chat.tsx");
  const convs = read("./ConvsPage.tsx");
  expect(chat).toContain("planFromHistoryStream");
  expect(convs).toContain("planFromHistoryStream");
});
