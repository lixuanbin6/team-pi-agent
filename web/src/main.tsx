import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { initTheme } from "./theme";

initTheme(); // 首屏渲染前落主题，避免亮暗闪切（index.html 内联脚本已提前设 data-theme，这里兜底兜 colorScheme）

createRoot(document.getElementById("root")!).render(<StrictMode><App/></StrictMode>);
