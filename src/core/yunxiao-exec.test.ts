// yunxiao-exec.test.ts — 执行器状态机全分支 + payload 组装纯函数（统一决策阶段三·任务 1）
//
// 隔离（仓库惯例）：beforeEach 重指 TEAM_PI_DECISION_DIR 临时目录 + 复位/重领决策写闸 +
// setClock 控制服务时钟；audit.log 属 preload 临时 WF_ROOT（同进程共享），条目断言用独有
// MARK 只数自己的（audit.test.ts 同款规则）。
//
// 假桩不连外网（全局约束）：执行器用例经 __setBatchClientFactoryForTest 注入进程内假客户端
// （transport 注入，接口节允许）；另有一条端到端用例 spawn 仓内 fixture 脚本走真实 stdio
// 链路（client+executor 接线），同样不连真实云效/MCP。
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDecisionRecord, loadDecisionRecord, setItemStatus, setClock, cancelDecision, type DecisionItem } from "./decision-store";
import { setApproveAllowlist } from "./decision-accounts";
import { approveItems } from "./decision-authz";
import { initDecisionGate, __resetDecisionGateForTest } from "./decision-gate";
import { DECISION_DIR } from "./paths";
import { subscribe } from "./bus";
import { buildCreatePayload, buildUpdatePayload, executeApprovedBatch, __setBatchClientFactoryForTest } from "./yunxiao-exec";
import { YunxiaoMcpClient, type McpCallResult } from "./yunxiao-mcp-client";

const FIXTURE = join(import.meta.dir, "fixtures", "fake-yunxiao-mcp.mjs");
const CFG = { orgId: "org-1", spaceId: "sp-1", taskTypeId: "tt-1" };
const MARK = "EX-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e6).toString(36); // audit 条目独有标记
let NOW = 0;

beforeEach(() => {
  process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-exec-"));
  delete process.env.YUNXIAO_SPACE_CONFIG;
  delete process.env.YUNXIAO_DEFAULT_ASSIGNEE;
  NOW = Date.now();
  setClock(() => NOW);
  __resetDecisionGateForTest();
  // 种子：operator "alice" ↔ 编号 "da-1"（存活账号）+ projA 批准名单（decision-authz.test.ts 同款）
  mkdirSync(DECISION_DIR(), { recursive: true });
  writeFileSync(join(DECISION_DIR(), "accounts.json"), JSON.stringify({ alice: { id: "da-1", createdAt: 0 } }));
  setApproveAllowlist("projA", ["da-1"]);
  expect(initDecisionGate("projA")).toEqual({ ok: true });
  __setBatchClientFactoryForTest(null); // 复位为默认工厂，防上一用例注入泄漏
});
afterEach(() => {
  __resetDecisionGateForTest();
  __setBatchClientFactoryForTest(null);
});

// ---------- 夹具 ----------
const item = (id: string, kind = "yunxiao.create", title = `${id}-${MARK}`, payload: Record<string, unknown> = {}): DecisionItem =>
  ({ itemId: id, kind, title, payload, status: "pending" });

const rec = (items: DecisionItem[]) =>
  createDecisionRecord({
    planVersion: 3, workspace: "projA", accountId: "da-1",
    origin: { task: "T1", session: "s1", step: "create" }, source: "web" as const,
    deadlineAt: NOW + 48 * 3600_000, items,
  });

const approve = (id: string, itemIds: string[]) => {
  expect(approveItems(id, "da-1", itemIds, NOW)).toBe(true);
};

const ok = (text = JSON.stringify({ id: "wf-ok-1" })): McpCallResult => ({ ok: true, text });
const biz = (): McpCallResult => ({ ok: false, kind: "business", text: "业务失败：校验不通过" });
const tmo = (): McpCallResult => ({ ok: false, kind: "timeout", text: "云效 MCP create_work_item 超时 (120s)" });
const tra = (): McpCallResult => ({ ok: false, kind: "transport", text: "云效 MCP 进程退出" });

interface FakeClient {
  call: (tool: string, args: Record<string, unknown>) => Promise<McpCallResult>;
  close: () => void;
  calls: { tool: string; args: Record<string, unknown> }[];
  closed: boolean;
}
const fakeClient = (results: McpCallResult[]): FakeClient => {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const c: FakeClient = {
    calls,
    closed: false,
    call: async (tool, args) => {
      calls.push({ tool, args });
      return results[calls.length - 1] ?? ok();
    },
    close: () => { c.closed = true; },
  };
  return c;
};
const inject = (c: FakeClient) => __setBatchClientFactoryForTest(() => c);

// ---------- 执行器状态机 ----------
describe("executeApprovedBatch：状态机", () => {
  test("无 approval → throw（授权仅来自 approveItems 显式动作）", async () => {
    const r = rec([item("i1")]);
    await expect(executeApprovedBatch(r.id)).rejects.toThrow(/approval|批准/);
  });

  test("批准后逐项串行 done + externalRef 落盘，批次结束 close", async () => {
    const r = rec([item("i1"), item("i2")]);
    approve(r.id, ["i1", "i2"]);
    const c = fakeClient([ok(JSON.stringify({ id: "wf-1" })), ok(JSON.stringify({ serialNumber: "HLKCRM-7" }))]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res).toEqual({ done: ["i1", "i2"], failed: [], verify: [], skipped: [], remaining: [] });
    expect(c.calls.map((x) => x.tool)).toEqual(["create_work_item", "create_work_item"]);
    const back = loadDecisionRecord(r.id)!;
    expect(back.items[0].status).toBe("done");
    expect(back.items[0].externalRef).toBe("wf-1");
    expect(back.items[1].externalRef).toBe("HLKCRM-7");
    expect(c.closed).toBe(true);
  });

  test("business 失败 → failed 停批，后续保持 pending 不发起", async () => {
    const r = rec([item("i1"), item("i2"), item("i3")]);
    approve(r.id, ["i1", "i2", "i3"]);
    const c = fakeClient([ok(), biz()]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res).toEqual({ done: ["i1"], failed: ["i2"], verify: [], skipped: [], remaining: [] });
    expect(c.calls.length).toBe(2); // i3 绝不发起
    expect(loadDecisionRecord(r.id)!.items[2].status).toBe("pending");
  });

  test("timeout → verify 停批（结果未知，不重发不猜远端）", async () => {
    const r = rec([item("i1"), item("i2")]);
    approve(r.id, ["i1", "i2"]);
    const c = fakeClient([tmo()]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res).toEqual({ done: [], failed: [], verify: ["i1"], skipped: [], remaining: [] });
    expect(c.calls.length).toBe(1);
    expect(loadDecisionRecord(r.id)!.items[1].status).toBe("pending");
  });

  test("transport → verify 停批（进程崩溃结果未知）", async () => {
    const r = rec([item("i1"), item("i2")]);
    approve(r.id, ["i1", "i2"]);
    const c = fakeClient([tra()]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res).toEqual({ done: [], failed: [], verify: ["i1"], skipped: [], remaining: [] });
    expect(c.calls.length).toBe(1);
    expect(loadDecisionRecord(r.id)!.items[1].status).toBe("pending");
  });

  test("claimed 拦截二次发起：在跑项进 remaining，不产生任何 MCP 调用", async () => {
    const r = rec([item("i1"), item("i2")]);
    approve(r.id, ["i1", "i2"]);
    setItemStatus(r.id, "i1", "claimed"); // 模拟首个 run 已领取（并发在跑/崩溃遗留）
    const c = fakeClient([]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res).toEqual({ done: [], failed: [], verify: [], skipped: [], remaining: ["i1", "i2"] });
    expect(c.calls.length).toBe(0);
    expect(loadDecisionRecord(r.id)!.items[0].status).toBe("claimed"); // 不动他人领取
  });

  test("已终态 item 跳过（授权未 consumed 也不重发），仅跑 pending", async () => {
    const r = rec([item("i1"), item("i2")]);
    approve(r.id, ["i1", "i2"]);
    setItemStatus(r.id, "i1", "done", "wf-already");
    const c = fakeClient([ok()]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res).toEqual({ done: ["i2"], failed: [], verify: [], skipped: ["i1"], remaining: [] });
    expect(c.calls.length).toBe(1);
    expect(loadDecisionRecord(r.id)!.items[0].externalRef).toBe("wf-already"); // 不被覆盖
  });

  test("全部终态 → 无动作（完成即失效由 checkActionAllowed/consumed 承担）", async () => {
    const r = rec([item("i1")]);
    approve(r.id, ["i1"]);
    setItemStatus(r.id, "i1", "done", "wf-9");
    const c = fakeClient([]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res).toEqual({ done: [], failed: [], verify: [], skipped: ["i1"], remaining: [] });
    expect(c.calls.length).toBe(0);
  });

  test("迭代限 approval.itemIds：清单外 item 不执行也不进 remaining", async () => {
    const r = rec([item("i1"), item("i2")]);
    approve(r.id, ["i1"]); // 仅批 i1
    const c = fakeClient([ok()]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res).toEqual({ done: ["i1"], failed: [], verify: [], skipped: [], remaining: [] });
    expect(c.calls.length).toBe(1);
    expect(loadDecisionRecord(r.id)!.items[1].status).toBe("pending");
  });

  test("cancelled 记录 → 不发起，进 remaining（已成功项不回退）", async () => {
    const r = rec([item("i1")]);
    approve(r.id, ["i1"]);
    cancelDecision(r.id, "alice", "反悔");
    const c = fakeClient([]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res).toEqual({ done: [], failed: [], verify: [], skipped: [], remaining: ["i1"] });
    expect(c.calls.length).toBe(0);
    expect(loadDecisionRecord(r.id)!.items[0].status).toBe("pending");
  });

  test("批准过期（30 分钟窗）→ 拒绝发起，进 remaining", async () => {
    const r = rec([item("i1")]);
    approve(r.id, ["i1"]);
    setClock(() => NOW + 31 * 60_000); // 越过授权窗
    const c = fakeClient([]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res.remaining).toEqual(["i1"]);
    expect(c.calls.length).toBe(0);
    expect(loadDecisionRecord(r.id)!.items[0].status).toBe("pending");
  });

  test("成功返回但解析不出工单编号 → verify 停批（不能唯一对应即转待核实）", async () => {
    const r = rec([item("i1")]);
    approve(r.id, ["i1"]);
    const c = fakeClient([ok(JSON.stringify({ foo: "bar" }))]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res.verify).toEqual(["i1"]);
    expect(loadDecisionRecord(r.id)!.items[0].status).toBe("verify");
  });

  test("成功返回纯散文 → verify 停批（截断原文只进审计 note，不造垃圾 externalRef）", async () => {
    const myMark = "EX-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
    const r = rec([item("i1", "yunxiao.create", `散文-${myMark}`), item("i2")]);
    approve(r.id, ["i1", "i2"]);
    const c = fakeClient([ok("Created successfully"), ok()]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res).toEqual({ done: [], failed: [], verify: ["i1"], skipped: [], remaining: [] });
    expect(c.calls.length).toBe(1); // 停批：后续项不发起
    const back = loadDecisionRecord(r.id)!;
    expect(back.items[0].status).toBe("verify");
    expect(back.items[0].externalRef).toBeUndefined(); // 绝不以散文落编号
    expect(back.items[1].status).toBe("pending");
    // 审计 note 含截断原文（审计宁可有值不空的是 note，不是编号）
    const lines = readFileSync(join(process.env.PI_WORKFLOWS_ROOT!, "audit.log"), "utf8").trim().split("\n");
    const mine = lines
      .map((l) => JSON.parse(l) as { action: string; detail?: string })
      .filter((e) => e.action === "yunxiao.batch.item" && (e.detail ?? "").includes(myMark));
    expect(mine.length).toBe(1);
    expect(mine[0].detail).toContain("Created successfully");
  });

  test("yunxiao.update item → update_work_item 工具 + buildUpdatePayload 组装", async () => {
    process.env.YUNXIAO_SPACE_CONFIG = JSON.stringify(CFG);
    const r = rec([item("u1", "yunxiao.update", `流转-${MARK}`, { workItemId: "w-9", status: "100010", assignedTo: "u5" })]);
    approve(r.id, ["u1"]);
    const c = fakeClient([ok(JSON.stringify({ id: "w-9" }))]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res.done).toEqual(["u1"]);
    expect(c.calls[0].tool).toBe("update_work_item");
    expect(c.calls[0].args).toEqual({
      organizationId: "org-1", workItemId: "w-9",
      updateWorkItemFields: { status: "100010", assignedTo: "u5" },
    });
  });

  test("逐项写 kernel audit（action=yunxiao.batch.item，operator=批准账号）", async () => {
    const myMark = "EX-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8); // 本用例独有标记（同文件其余用例的 title 不含它）
    const r = rec([item("i1", "yunxiao.create", `任务一-${myMark}`), item("i2", "yunxiao.create", `任务二-${myMark}`)]);
    approve(r.id, ["i1", "i2"]);
    const c = fakeClient([ok(JSON.stringify({ id: "wf-a" })), biz()]);
    inject(c);
    await executeApprovedBatch(r.id);
    const lines = readFileSync(join(process.env.PI_WORKFLOWS_ROOT!, "audit.log"), "utf8").trim().split("\n");
    const mine = lines
      .map((l) => JSON.parse(l) as { operator: string; action: string; object: string; detail?: string })
      .filter((e) => e.action === "yunxiao.batch.item" && (e.detail ?? "").includes(myMark));
    expect(mine.length).toBe(2); // 成功/失败各一条，审计不把失败记成成功（note 里有失败文本）
    expect(mine[0].operator).toBe("da-1");
    expect(mine[1].detail).toContain("业务失败");
  });

  test("每次 item 状态变更 emit pi:decision（进度经既有事件暴露）", async () => {
    const r = rec([item("i1")]);
    approve(r.id, ["i1"]);
    const c = fakeClient([ok()]);
    inject(c);
    const states: string[] = [];
    const off = subscribe((frame) => {
      try {
        const ev = JSON.parse(frame.replace(/^data: /, "").trim()) as { type?: string; id?: string; state?: string };
        if (ev.type === "pi:decision" && ev.id === r.id && ev.state) states.push(ev.state);
      } catch { /* 非决策帧忽略 */ }
    });
    try {
      await executeApprovedBatch(r.id);
    } finally {
      off();
    }
    expect(states.length).toBeGreaterThanOrEqual(2); // claim + done 各至少一帧
  });

  test("端到端：spawn 仓内 fixture 假桩走真实 stdio，done + externalRef（不连外网）", async () => {
    const r = rec([item("i1", "yunxiao.create", `E2E-${MARK}`)]);
    approve(r.id, ["i1"]);
    const spawned: YunxiaoMcpClient[] = [];
    __setBatchClientFactoryForTest(() => {
      const c = new YunxiaoMcpClient({ command: process.execPath, args: [FIXTURE] });
      spawned.push(c);
      return c;
    });
    const res = await executeApprovedBatch(r.id);
    expect(res.done).toEqual(["i1"]);
    expect(loadDecisionRecord(r.id)!.items[0].externalRef).toBe("wfFake123");
    for (const c of spawned) c.close();
  });
});

// ---------- payload 组装纯函数（兜底值锚定扩展原实现）----------
describe("buildCreatePayload / buildUpdatePayload：纯函数", () => {
  test("create：assignedTo/customFieldValues 兜底 + 父子挂接键 parentId + subject 回退 title", () => {
    const p = buildCreatePayload(
      item("i1", "yunxiao.create", "回退标题", { subject: "标题", description: "描述", parentWorkItemId: "parent-1" }),
      CFG,
    );
    expect(p).toEqual({
      organizationId: "org-1", spaceId: "sp-1", subject: "标题", description: "描述",
      formatType: "MARKDOWN", workitemTypeId: "tt-1",
      assignedTo: "68ec74a419f260d93e7bbe2f", // shim 兜底（锚定扩展原值）
      parentId: "parent-1", // 云效 create_work_item 入参键是 parentId（parentWorkItemId 会被丢弃）
      customFieldValues: { "e9fba0c0f74301ff43352b1ce5": "开发任务", "priority": "0153d2b926b781207ce1ffb0b8" },
    });
    expect(buildCreatePayload(item("x", "yunxiao.create", "回退标题"), CFG).subject).toBe("回退标题");
  });

  test("create：assignedTo 三级链（显式 > cfg.defaultAssignee > env YUNXIAO_DEFAULT_ASSIGNEE）；cfg.defaultCustomFields 优先", () => {
    process.env.YUNXIAO_DEFAULT_ASSIGNEE = "env-user";
    expect(buildCreatePayload(item("a", "yunxiao.create", "t", { subject: "t", assignedTo: "u9" }), CFG).assignedTo).toBe("u9");
    expect(buildCreatePayload(item("b", "yunxiao.create", "t", { subject: "t" }), { ...CFG, defaultAssignee: "u8" }).assignedTo).toBe("u8");
    expect(buildCreatePayload(item("c", "yunxiao.create", "t", { subject: "t" }), CFG).assignedTo).toBe("env-user");
    expect(buildCreatePayload(item("d", "yunxiao.create", "t", { subject: "t" }), { ...CFG, defaultCustomFields: { "x": "1" } }).customFieldValues).toEqual({ "x": "1" });
    delete process.env.YUNXIAO_DEFAULT_ASSIGNEE;
  });

  test("update：计划开始/完成写自定义字段 79/80", () => {
    const p = buildUpdatePayload(
      item("u1", "yunxiao.update", "u", { workItemId: "w-1", plannedStartAt: "2026-01-02 08:00:00", plannedEndAt: "2026-01-03 18:00:00" }),
      CFG,
    );
    expect(p).toEqual({
      organizationId: "org-1", workItemId: "w-1",
      updateWorkItemFields: { customFieldValues: { "79": "2026-01-02 08:00:00", "80": "2026-01-03 18:00:00" } },
    });
  });

  test("update：流转已完成 100014 自动补当日计划起止；显式传参优先", () => {
    const p = buildUpdatePayload(item("u2", "yunxiao.update", "u", { workItemId: "w-2", status: "100014" }), CFG);
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    expect(p).toEqual({
      organizationId: "org-1", workItemId: "w-2",
      updateWorkItemFields: { status: "100014", customFieldValues: { "79": `${day} 00:00:00`, "80": `${day} 23:59:59` } },
    });
    const p2 = buildUpdatePayload(
      item("u3", "yunxiao.update", "u", { workItemId: "w-3", status: "已完成", plannedStartAt: "2026-05-01 09:00:00" }),
      CFG,
    );
    expect((p2.updateWorkItemFields as { customFieldValues: Record<string, string> }).customFieldValues["79"]).toBe("2026-05-01 09:00:00");
  });
});

// ===== 状态名 → identifier 映射（2026-12-16 事故：status:"处理中" 直发云效 400 status not existed）=====
describe("yunxiao 状态名映射", () => {
  test("buildUpdatePayload：状态名映射为云效 identifier（处理中→100010 / 已完成→100014）", () => {
    const p1 = buildUpdatePayload(item("s1", "yunxiao.update", "t", { workItemId: "w-1", status: "处理中" }), CFG);
    expect((p1.updateWorkItemFields as { status: string }).status).toBe("100010");
    const p2 = buildUpdatePayload(item("s2", "yunxiao.update", "t", { workItemId: "w-2", status: "已完成" }), CFG);
    expect((p2.updateWorkItemFields as { status: string }).status).toBe("100014");
  });

  test("执行器：状态名 → MCP 收到 identifier（处理中）", async () => {
    process.env.YUNXIAO_SPACE_CONFIG = JSON.stringify(CFG);
    const r = rec([item("u1", "yunxiao.update", `处理中-${MARK}`, { workItemId: "w-9", status: "处理中" })]);
    approve(r.id, ["u1"]);
    const c = fakeClient([ok(JSON.stringify({ id: "w-9" }))]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(res.done).toEqual(["u1"]);
    expect(c.calls[0].args).toMatchObject({ updateWorkItemFields: { status: "100010" } });
  });

  test("执行器：未知状态名 fail-closed——不调 MCP、failed 停批、note 给出可用名", async () => {
    process.env.YUNXIAO_SPACE_CONFIG = JSON.stringify(CFG);
    const r = rec([
      item("u1", "yunxiao.update", `未知状态-${MARK}`, { workItemId: "w-9", status: "乱写状态" }),
      item("u2", "yunxiao.update", `后续-${MARK}`, { workItemId: "w-10", status: "已完成" }),
    ]);
    approve(r.id, ["u1", "u2"]);
    const c = fakeClient([ok()]);
    inject(c);
    const res = await executeApprovedBatch(r.id);
    expect(c.calls.length).toBe(0);
    expect(res.failed).toEqual(["u1"]);
    expect(res.remaining).toEqual([]); // 与 business 失败同语义：failed 停批，后续项保持 pending（磁盘态）
    const saved = loadDecisionRecord(r.id)!;
    expect(saved.items[0].status).toBe("failed");
    expect(saved.items[0].note).toContain("未知云效状态名");
    expect(saved.items[0].note).toContain("处理中");
    expect(saved.items[1].status).toBe("pending"); // 后续项未发起
  });
});

test("update 成功返回无 id 文本（Work item updated successfully）→ done + externalRef=payload.workItemId，不误判 verify", async () => {
  process.env.YUNXIAO_SPACE_CONFIG = JSON.stringify(CFG);
  const r = rec([item("u1", "yunxiao.update", `更新-${MARK}`, { workItemId: "7ba9f90c73611e2b6fd130b96f", status: "已完成" })]);
  approve(r.id, ["u1"]);
  const c = fakeClient([ok('{\n  "success": true,\n  "message": "Work item updated successfully"\n}')]);
  inject(c);
  const res = await executeApprovedBatch(r.id);
  expect(res.done).toEqual(["u1"]);
  expect(res.verify).toEqual([]);
  const saved = loadDecisionRecord(r.id)!;
  expect(saved.items[0].status).toBe("done");
  expect(saved.items[0].externalRef).toBe("7ba9f90c73611e2b6fd130b96f");
});
