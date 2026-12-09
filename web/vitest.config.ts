// vitest.config.ts — 前端组件测试专用（PLAN-v12 E 组）：仅作用于 web/ 侧，src/ 继续走 bun test，不迁移既有测试。
// 与 bun test 的边界：bunfig.toml [test] pathIgnorePatterns 把 web/src/**/*.test.tsx 排除在 bun test 之外，
// 本配置的 include 只收 .test.tsx——两套 runner 各管各的文件后缀，互不越界。
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

export default defineConfig({
  root: resolve(import.meta.dirname), // 固定到 web/，任何 cwd 下跑结果一致（与 vite.config.ts 同款写法）
  plugins: [react()],
  test: {
    environment: "happy-dom", // DOM 环境：RTL 渲染真实组件
    include: ["src/**/*.test.tsx"], // 仅组件渲染测试；既有纯函数测试（.test.ts，bun:test）不在此列
    globals: false, // 显式 import { describe, it, expect } from "vitest"——根 tsconfig 的 types 无需加 vitest/globals
    setupFiles: ["./src/test/setup.ts"],
  },
});
