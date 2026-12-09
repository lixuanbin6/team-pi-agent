import { describe, expect, test } from "bun:test";
import { groupTickets, stageAction, devKickoffPrompt } from "./model";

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

describe("devKickoffPrompt：开始开发指令按工单规模分档（G3）", () => {
  const light = devKickoffPrompt({ id: "HLKCRM-3952", scale: "light" });
  const full = devKickoffPrompt({ id: "HLKCRM-3952", scale: "full" });
  const legacy = devKickoffPrompt({ id: "HLKCRM-3952" }); // 旧票无 scale 字段

  test("light：不建云效任务，先确认范围再直接实现", () => {
    expect(light).toContain("light 档");
    expect(light).not.toContain("创建父任务");      // 无云效建任务步骤（防模型自由发挥去建父子任务）
    expect(light).not.toContain("确认创建");
    expect(light).toContain("ask_user");
    expect(light).toContain("按范围实现");
    expect(light).toContain("HLKCRM-3952");          // 设计要点按工单号寻址
    expect(light).toContain("按确认范围直接实现");
  });

  test("full/缺省（旧票）：云效任务改确认制——起草后 ask_user 确认再创建，不再直接建", () => {
    for (const p of [full, legacy]) {
      expect(p).toContain("云效");
      expect(p).toContain("ask_user");
      expect(p).toContain("[确认创建, 需要修改]");
      expect(p).toContain("先不要创建");           // 确认制：起草≠创建
      expect(p).toContain("云效任务建完后再开始编码");
      expect(p).toContain("HLKCRM-3952");
    }
    expect(full).toEqual(legacy);                    // 缺省 = full（向后兼容）
  });

  test("两档结构分明：light 无云效写入话术，full 保留父子任务起草", () => {
    expect(light).not.toContain("确认创建");
    expect(full).toContain("父任务");
  });
});
