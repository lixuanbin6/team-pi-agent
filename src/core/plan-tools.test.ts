// plan-tools.test.ts — set_plan/update_step 模型工具（形状照 ask-gate；io 注入可测）
import { describe, expect, test } from "bun:test";
import { createPlanTools } from "./plan-tools";
import type { Plan } from "./plan-store";

const makeIO = () => {
  const calls: any[] = [];
  const plans: Plan[] = [];
  let seq = 0;
  return {
    calls,
    io: {
      getPlanState: (_key: string) => ({ active: plans[plans.length - 1] ?? null, history: plans }),
      setPlan: (_key: string, title: string, steps: string[]): Plan => {
        calls.push(["setPlan", title, steps]);
        const p: Plan = { id: `p${++seq}`, title, steps: steps.map((t, i) => ({ n: i + 1, text: t, status: "pending" as const })), status: "active", createdAt: 1, updatedAt: 1 };
        plans.push(p);
        return p;
      },
      updateStep: (_key: string, n: number, status: string): Plan | null => {
        calls.push(["updateStep", n, status]);
        const p = plans[plans.length - 1];
        if (!p) return null;
        const st = p.steps.find((s) => s.n === n);
        if (!st) return null;
        st.status = status as Plan["steps"][number]["status"];
        return { ...p };
      },
    },
  };
};

describe("plan-tools", () => {
  test("工具元数据：name/label/description/parameters 形状照 ask-gate（required 齐全）", () => {
    const { io } = makeIO();
    const tools = createPlanTools("k", () => {}, io);
    expect(tools.map((t) => t.name)).toEqual(["set_plan", "update_step"]);
    for (const t of tools) {
      expect(t.label).toBeTruthy();
      expect(t.description).toBeTruthy();
      expect(t.parameters.type).toBe("object");
      expect(Array.isArray(t.parameters.required) && t.parameters.required.length > 0).toBe(true);
    }
    expect(tools[0].parameters.required).toEqual(["title", "steps"]);
    expect(tools[1].parameters.required).toEqual(["n", "status"]);
  });

  test("set_plan：调 io.setPlan 并 emit {type:'plan', plan}", async () => {
    const { io, calls } = makeIO();
    const frames: any[] = [];
    const [setPlanTool] = createPlanTools("k", (f) => frames.push(f), io);
    const r = await setPlanTool.execute("id1", { title: "重做计划卡", steps: ["a", "b"] });
    expect(r.isError).toBe(false);
    expect(calls[0]).toEqual(["setPlan", "重做计划卡", ["a", "b"]]);
    expect(frames.length).toBe(1);
    expect(frames[0].type).toBe("plan");
    expect(frames[0].plan.title).toBe("重做计划卡");
    expect(frames[0].plan.steps.map((s: any) => s.status)).toEqual(["pending", "pending"]);
  });

  test("update_step：正常流转 emit；越界 n → isError:true", async () => {
    const { io } = makeIO();
    const frames: any[] = [];
    const [setPlanTool, updateStepTool] = createPlanTools("k", (f) => frames.push(f), io);
    await setPlanTool.execute("id0", { title: "t", steps: ["a"] });
    const r = await updateStepTool.execute("id1", { n: 1, status: "done" });
    expect(r.isError).toBe(false);
    expect(frames.at(-1).plan.steps[0].status).toBe("done");
    const bad = await updateStepTool.execute("id2", { n: 9, status: "done" });
    expect(bad.isError).toBe(true);
  });

  test("参数缺失/类型错 → isError:true，不抛异常", async () => {
    const { io } = makeIO();
    const [setPlanTool, updateStepTool] = createPlanTools("k", () => {}, io);
    expect((await setPlanTool.execute("id1", {})).isError).toBe(true);
    expect((await setPlanTool.execute("id2", { title: "", steps: [] })).isError).toBe(true);
    expect((await setPlanTool.execute("id3", { title: "t", steps: "not-array" } as any)).isError).toBe(true);
    expect((await updateStepTool.execute("id4", {})).isError).toBe(true);
    expect((await updateStepTool.execute("id5", { n: 1 })).isError).toBe(true);
    expect((await updateStepTool.execute("id6", { n: 1.5, status: "done" })).isError).toBe(true);
  });
});
