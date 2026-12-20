// theme.ts — 主题切换（PLAN-UI-ALIGN U1）：光主题默认，暗色 opt-in；localStorage 持久化
// 读写口收敛在此，App/首屏引导都走这两个函数，避免散落读写造成闪烁不一致。
export type Theme = "light" | "dark";

const KEY = "pi:theme";

export const getTheme = (): Theme => (localStorage.getItem(KEY) === "dark" ? "dark" : "light");

export function applyTheme(t: Theme): void {
  const root = document.documentElement;
  if (t === "dark") root.dataset.theme = "dark";
  else delete root.dataset.theme;
  root.style.colorScheme = t;
  // PLAN-UI-UNIFY 阶段1：浏览器框 theme-color 跟随主题（亮 #f7f6f3 / 暗 #1a1a1a）
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t === "dark" ? "#1a1a1a" : "#f7f6f3");
}

export const initTheme = (): Theme => { const t = getTheme(); applyTheme(t); return t; };

export function setTheme(t: Theme): Theme {
  localStorage.setItem(KEY, t);
  applyTheme(t);
  return t;
}

export const toggleTheme = (): Theme => setTheme(getTheme() === "dark" ? "light" : "dark");
