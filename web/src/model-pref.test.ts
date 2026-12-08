import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

test("模型选择不被自动解析覆盖（选了又弹回旧值的根因）", () => {
  const chat = read("./components/Chat.tsx");
  const convs = read("./components/ConvsPage.tsx");
  const composer = read("./components/chat/Composer.tsx");

  // Chat：显式选择置位守卫，后续 effect 重跑直接跳过
  expect(chat).toContain("modelPickedRef");
  expect(chat).toContain("if (modelPickedRef.current) return;");
  expect(chat).toContain("setModelRef={pickModelRef}");
  // localStorage 在 /settings 响应回来时才读（修过期闭包覆盖刚选的新模型）
  expect(chat).toMatch(/api<\{ defaultProvider[\s\S]*?then\(\(s\) => \{\s*\n\s*\/\/ localStorage 在响应回来时才读/);
  expect(chat.split("const userPick = localStorage.getItem").length - 1).toBe(1);
  const chatThen = chat.slice(chat.indexOf('then((s) => {'), chat.indexOf("}, [groups, role, roles]"));
  expect(chatThen).toContain('localStorage.getItem("pi:model")');

  // ConvsPage：同步偏好链优先（不发 /settings，切线当帧生效）
  expect(convs).toContain("链上有值就同步解析");
  expect(convs).toContain("parseModelRef(src)");
  // /settings 只在全链为空时兜底；迟到响应按解析代数对账，过期即弃
  expect(convs).toContain("const my = ++resolveGen.current;");
  expect(convs).toContain("if (my !== resolveGen.current) return;");
  expect(convs.match(/resolveGen\.current\+\+/g)?.length).toBeGreaterThan(0);
  // Composer：用户选中仍持久化 pi:model（第二批任务1 搜索式 combobox——pickModel 回调内持久化，行为不变）
  expect(composer).toContain('localStorage.setItem("pi:model", value)');
  expect(composer).toContain("ModelCombobox"); // 模型选择器已是搜索式 combobox（千项不全量渲染 DOM）
  expect(composer).toContain('RECENT_MODELS_KEY = "pi:recentModels"'); // 最近使用置顶持久化
});
