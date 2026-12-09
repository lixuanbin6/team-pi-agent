// setup.ts — vitest 前端测试公共装配（由 web/vitest.config.ts setupFiles 挂载）
// 1) jest-dom 匹配器（toBeInTheDocument / toHaveTextContent / toHaveAttribute …）
// 2) globals=false 时 RTL 不会自动 cleanup（它探测不到全局 afterEach），这里显式收尾，
//    防止上一个用例的 DOM 残留污染 getByRole 等查询。
import "@testing-library/jest-dom/vitest";
import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

afterEach(() => cleanup());
