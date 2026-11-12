// TicketList/ExpandRow props 透传完整性：组件里用到的回调必须在 props 里声明并传入
// 回归背景：ExpandRow 用 onError 但 TicketList 未接，运行时 ReferenceError 白屏（2026-09-18）
// P1-b 更新：onError 改由 AppContext 提供（useApp 注入，不存在 ReferenceError 形态）；
//   其余 5 个工单级回调仍是 props 透传，继续静态断言。源文件已从 App.tsx 拆至 components/。
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";

const board = readFileSync(new URL("./components/Board.tsx", import.meta.url), "utf8");
const ticketlist = readFileSync(new URL("./components/TicketList.tsx", import.meta.url), "utf8");

describe("TicketList props wiring", () => {
  test("ExpandRow 使用的回调都在 TicketList props 中", () => {
    const tlBody = ticketlist.slice(ticketlist.indexOf("export function TicketList"), ticketlist.indexOf("function ExpandRow"));
    for (const cb of ["setAlias", "setSprint", "setRelated", "pickerFor", "showArtifacts"]) {
      expect(tlBody.includes(cb)).toBe(true);
    }
  });
  test("onError 不再经 props：TicketList 从 AppContext 取（防 ReferenceError 形态消失）", () => {
    expect(ticketlist.includes("useApp()")).toBe(true);
    expect(ticketlist).toContain("onError } = useApp()");
  });
  test("Board 渲染 TicketList（挂载点仍在）", () => {
    expect(board).toMatch(/<TicketList[^>]+>/);
  });
});
