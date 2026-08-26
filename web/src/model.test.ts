import { describe, expect, test } from "bun:test";
import { groupTickets, stageAction } from "./model";

const tickets = {
  A: { id: "A", stage: "picked", updatedAt: "2026-01-01" },
  B: { id: "B", stage: "done", updatedAt: "2026-01-02" },
  C: { id: "C", stage: "picked", updatedAt: "2026-01-03" },
} as const;

describe("workflow board", () => {
  test("groups tickets by workflow stage", () => {
    expect(groupTickets(tickets).picked.map((t) => t.id)).toEqual(["C", "A"]);
    expect(groupTickets(tickets).done.map((t) => t.id)).toEqual(["B"]);
  });

  test("shows the single valid next action", () => {
    expect(stageAction("picked")).toEqual({ to: "confirmed", label: "确认需求", confirm: true });
    expect(stageAction("done")).toEqual({ to: "cased", label: "生成 Case", confirm: false });
    expect(stageAction("deployed")).toBeNull();
  });
});
