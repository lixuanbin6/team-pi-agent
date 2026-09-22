// TicketList/ExpandRow props 透传完整性：组件里用到的回调必须在 props 里声明并传入
// 回归背景：ExpandRow 用 onError 但 TicketList 未接，运行时 ReferenceError 白屏（2026-09-18）
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

describe("TicketList props wiring", () => {
  test("ExpandRow 使用的回调都在 TicketList props 中", () => {
    const tlBody = src.slice(src.indexOf("function TicketList"), src.indexOf("function ExpandRow"));
    for (const cb of ["onError", "setAlias", "setSprint", "setRelated", "pickerFor", "showArtifacts"]) {
      expect(tlBody.includes(cb)).toBe(true);
    }
  });
  test("Board 渲染 TicketList 时传入 onError", () => {
    const render = src.match(/<TicketList[^>]+>/)?.[0] ?? "";
    expect(render).toContain("onError={onError}");
  });
});
