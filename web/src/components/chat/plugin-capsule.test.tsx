// PC-1（PLAN-PLUGIN-CAPABILITY）前端通道测试：tokens/秒解析 + 速度胶囊渲染
// parseTokSpeed：pi-token-speed 的 setStatus 文本形态（含 ANSI 色码前缀）→ 数值；解析不到返回 null（胶囊隐藏）
// 速度胶囊：speed=null 不渲染；有值渲染「速度 N tok/s」
import { describe, test, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { TokenCapsules, parseTokSpeed } from "./TokenCapsules";

describe("parseTokSpeed（插件状态 → tokens/秒）", () => {
  test("pi-token-speed 真实形态：ANSI 色码包裹的 '255.7 tok/s'", () => {
    expect(parseTokSpeed("\u001b[38;2;0;200;0m255.7 tok/s\u001b[0m")).toBeCloseTo(255.7);
  });
  test("普通形态与单位变体", () => {
    expect(parseTokSpeed("42 tok/s")).toBe(42);
    expect(parseTokSpeed("Speed: 8.2 tokens/s")).toBeCloseTo(8.2);
  });
  test("解析不到 → null（无单位词 / 空 / 非正数）", () => {
    expect(parseTokSpeed("TPS 12.3")).toBeNull();
    expect(parseTokSpeed("")).toBeNull();
    expect(parseTokSpeed(undefined)).toBeNull();
    expect(parseTokSpeed("0 tok/s")).toBeNull();
  });
});

describe("速度胶囊（PC-1）", () => {
  test("有速度时渲染「速度 N tok/s」", () => {
    render(<TokenCapsules usage={{ tokens: 1000, contextWindow: 100_000, percent: 1 }} speed={42.5} />);
    expect(screen.getByText("42.5")).toBeInTheDocument();
    expect(document.querySelector(".tok-speed")).not.toBeNull();
  });
  test("speed 缺省/为 null 时不渲染胶囊（解析不到就不显示）", () => {
    const { container } = render(<TokenCapsules usage={{ tokens: 1000, contextWindow: 100_000, percent: 1 }} speed={null} />);
    expect(container.querySelector(".tok-speed")).toBeNull();
    expect(container.querySelector(".tok-cache")).toBeNull(); // 对照：cachePercent 也没有 → 两个胶囊都隐藏
  });
});
