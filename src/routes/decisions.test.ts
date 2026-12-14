// decisions.test.ts — 决策 REST API + SSE 事件（统一决策阶段二·任务 4）
//
// 七条断言逐字覆盖计划任务 4 步骤 1：①GET /decisions 返回 board 列表且带 label；
// ②GET /decisions/:id 对半截记录 404；③POST answers 成功映射 200、二次异值 409、过期 410、
// 缺失 404、cancelled 423；④POST answers 时 gateReady()===false → 503；⑤POST cancel 映射
// 200/404；⑥每次写后 bus 出现 pi:decision 事件（订阅断言）；⑦落盘抛错（records 目录只读）
// → 500 且返回体 error、不装成功。
//
// 隔离：beforeEach 重指 TEAM_PI_DECISION_DIR 临时目录 + 复位决策写闸（gate 不 init 即
// gateReady false）+ 固定服务时钟（过期用例确定性；决策系列测试既有先例，消费方均相对取时）。
// 模式：既有路由测试同款——直接调 handler（参数路由经 withRouteParam 注入 id）；
// bus 断言经 core/bus subscribe 收帧。
import { describe, test, expect, beforeEach } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECISION_DIR } from "../core/paths";
import {
  createDecisionRecord,
  cancelDecision,
  loadDecisionRecord,
  setClock,
  type DecisionRecord,
} from "../core/decision-store";
import { STATE_LABEL, type DecisionState } from "../core/decision-board";
import { initDecisionGate, gateReady, __resetDecisionGateForTest } from "../core/decision-gate";
import { subscribe } from "../core/bus";
import { decisionsRoutes } from "./decisions";
import { withRouteParam, type RouteTable } from "./types";

const NOW = Date.now(); // 模块求值时冻结：测试期间时钟恒定，过期/未过期判定确定

let rt: RouteTable;

beforeEach(() => {
  process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-route-"));
  __resetDecisionGateForTest();
  setClock(() => NOW);
  rt = decisionsRoutes();
});

// ---------- 调用助手：直接调 handler，参数路由经 withRouteParam ----------
const get = (query = "") => rt["GET /decisions"](new Request(`http://x/decisions${query}`));
const byId = (id: string) =>
  rt["GET /decisions/:id"](withRouteParam(new Request(`http://x/decisions/${id}`), "id", id));
const postAnswers = (id: string, body: unknown) =>
  rt["POST /decisions/:id/answers"](
    withRouteParam(
      new Request(`http://x/decisions/${id}/answers`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      "id",
      id,
    ),
  );
const postCancel = (id: string, body: unknown) =>
  rt["POST /decisions/:id/cancel"](
    withRouteParam(
      new Request(`http://x/decisions/${id}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      "id",
      id,
    ),
  );

const mkRecord = (over: { session?: string; deadlineAt?: number } = {}): DecisionRecord =>
  createDecisionRecord({
    planVersion: 3,
    workspace: "projA",
    accountId: "da-kernel",
    origin: { task: "plan", session: over.session ?? "conv-1", step: "confirm" },
    source: "web",
    deadlineAt: over.deadlineAt ?? NOW + 60_000,
    items: [{ itemId: "it-1", kind: "write", title: "写入决策文件", payload: {}, status: "pending" }],
  });

/** bus 订阅收帧：解析 `data: {...}` 为对象，返回帧数组与退订函数 */
const collectFrames = () => {
  const frames: Array<Record<string, unknown>> = [];
  const unsub = subscribe((frame) => frames.push(JSON.parse(frame.replace(/^data: /, "").trim())));
  return { frames, unsub };
};

describe("决策 REST API（routes/decisions）", () => {
  test("①GET /decisions 返回 board 列表且带 label；?session= 过滤", async () => {
    const a = mkRecord({ session: "conv-1" });
    const b = mkRecord({ session: "conv-2" });
    const res = await get();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { decisions: Array<Record<string, any>> };
    expect(body.decisions.map((d) => d.id).sort()).toEqual([a.id, b.id].sort());
    for (const d of body.decisions) {
      expect(d.state).toBe("pending");
      expect(d.label).toBe(STATE_LABEL[d.state as DecisionState]);
      expect(d.label).toBe("待答");
      expect(d.deadlineAt).toBe(NOW + 60_000);
      expect(d.planVersion).toBe(3);
      expect(d.workspace).toBe("projA");
      expect(d.origin).toEqual({ task: "plan", session: d.origin.session, step: "confirm" });
      expect(typeof d.summary).toBe("string");
      expect(d.summary).toContain("写入决策文件"); // items title 派生摘要
    }
    // ?session= 只留该会话的记录
    const filtered = (await (await get("?session=conv-2")).json()) as { decisions: Array<{ id: string }> };
    expect(filtered.decisions.map((d) => d.id)).toEqual([b.id]);
  });

  test("②GET /decisions/:id 半截/缺失 404；完好记录回完整记录+state", async () => {
    const rec = mkRecord();
    mkdirSync(join(DECISION_DIR(), "records"), { recursive: true });
    // 半截 JSON（文件名格式合法，id 格式闸放行后才论内容）：宁空勿崩 → 404
    writeFileSync(join(DECISION_DIR(), "records", "dc-9998.json"), `{"id":"dc-9998","ans`);
    expect((await byId("dc-9998")).status).toBe(404);
    expect((await byId("dc-999")).status).toBe(404); // 缺失（格式合法，无记录）
    const res = await byId(rec.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.id).toBe(rec.id);
    expect(body.state).toBe("pending");
    expect(body.items).toEqual(rec.items); // 完整记录（非投影）
    expect(body.answers).toBeNull();
    expect(body.origin).toEqual(rec.origin);
  });

  test("③POST answers 1:1 映射：200/409/410/404/423", async () => {
    initDecisionGate("projA");
    const rec = mkRecord();
    const ok = await postAnswers(rec.id, { by: "user", values: { q: "A" } });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).ok).toBe(true);
    expect(loadDecisionRecord(rec.id)?.answers?.values).toEqual({ q: "A" }); // 真落盘
    // 二次异值 → 409（冲突显示已处理）
    expect((await postAnswers(rec.id, { by: "user", values: { q: "B" } })).status).toBe(409);
    // 过期 → 410
    const old = mkRecord({ deadlineAt: NOW - 1 });
    expect((await postAnswers(old.id, { by: "user", values: { q: "A" } })).status).toBe(410);
    // 缺失 → 404
    expect((await postAnswers("dc-999", { by: "user", values: { q: "A" } })).status).toBe(404);
    // cancelled → 423（取消判定先于 expired：用已过期记录验证不被期限掩盖）
    const c = mkRecord({ deadlineAt: NOW - 1 });
    cancelDecision(c.id, "user", "no-longer-needed");
    expect((await postAnswers(c.id, { by: "user", values: { q: "A" } })).status).toBe(423);
  });

  test("④gateReady()===false → 写 API 一律 503（读不受限、不装成功）", async () => {
    const rec = mkRecord();
    expect(gateReady()).toBe(false); // beforeEach 复位后未 init
    const ans = await postAnswers(rec.id, { by: "user", values: { q: "A" } });
    expect(ans.status).toBe(503);
    const can = await postCancel(rec.id, { by: "user" });
    expect(can.status).toBe(503);
    // 读不受限
    expect((await get()).status).toBe(200);
    expect((await byId(rec.id)).status).toBe(200);
    // 不装成功：盘上无答案
    expect(loadDecisionRecord(rec.id)?.answers).toBeNull();
  });

  test("⑤POST cancel 映射 200/404", async () => {
    initDecisionGate("projA");
    const rec = mkRecord();
    const ok = await postCancel(rec.id, { by: "user", reason: "不要了" });
    expect(ok.status).toBe(200);
    expect(loadDecisionRecord(rec.id)?.cancelled?.reason).toBe("不要了"); // 真落盘
    // 幂等再取消仍 200
    expect((await postCancel(rec.id, { by: "user" })).status).toBe(200);
    expect((await postCancel("dc-999", { by: "user" })).status).toBe(404);
  });

  test("⑥每次成功写后 bus 出现 pi:decision 事件（id+state）；冲突不发事件", async () => {
    initDecisionGate("projA");
    const { frames, unsub } = collectFrames();
    try {
      const rec = mkRecord();
      await postAnswers(rec.id, { by: "user", values: { q: "A" } });
      await postCancel(rec.id, { by: "user", reason: "r" });
      const evts = frames.filter((f) => f.type === "pi:decision");
      expect(evts).toEqual([
        { type: "pi:decision", id: rec.id, state: "answered" },
        { type: "pi:decision", id: rec.id, state: "cancelled" },
      ]);
      // 409 冲突不是变更：不产生新事件
      expect((await postAnswers(rec.id, { by: "user", values: { q: "Z" } })).status).toBe(409);
      expect(frames.filter((f) => f.type === "pi:decision").length).toBe(2);
    } finally {
      unsub();
    }
  });

  // root 环境权限注入失效（chmod 不阻写）：skipIf 跳过，防假红（修复循环第 1 轮·连带③）
  test.skipIf(process.getuid?.() === 0)("⑦落盘抛错（records 目录只读）→ 500 且返回体 error、不装成功", async () => {
    initDecisionGate("projA");
    const rec = mkRecord();
    const recordsDir = join(DECISION_DIR(), "records");
    chmodSync(recordsDir, 0o555); // 只读：atomicWriteJson 的 tmp 写入即抛（EACCES）
    try {
      const res = await postAnswers(rec.id, { by: "user", values: { q: "A" } });
      expect(res.status).toBe(500);
      const body = (await res.json()) as { ok?: boolean; error?: string };
      expect(body.ok).toBe(false);
      expect(typeof body.error).toBe("string");
      expect(body.error!.length).toBeGreaterThan(0);
      // 不装成功：记录未被改（answers 仍 null）
      expect(loadDecisionRecord(rec.id)?.answers).toBeNull();
    } finally {
      chmodSync(recordsDir, 0o755); // 还原权限，保临时目录可清理
    }
  });

  test("⑧🔴 穿越拒绝：解码后 id 非 dc-N 格式一律 400（读/答/取消三路同闸）", async () => {
    initDecisionGate("projA"); // 闸就绪：让 id 校验真正被执行到（gate false 时写路一律 503，是④的领地）
    mkdirSync(join(DECISION_DIR(), "records"), { recursive: true });
    // records 外的可读 JSON：含字符串 id 即可被读原语捞回（审查复现场景）
    writeFileSync(join(DECISION_DIR(), "secret.json"), JSON.stringify({ id: "dc-evil", note: "越界内容" }));
    // 解码后形态（kernel decodeURIComponent 之后 handler 实收的就是它）：RED 时这里曾是 200（读越界成功）
    expect((await byId("../secret")).status).toBe(400);
    // 编码形态（%2F 可穿透 kernel 的 [^/]+）：同样 400，不落到 store
    expect((await byId("..%2Fsecret")).status).toBe(400);
    expect((await byId("..%2F..%2Fid-seq")).status).toBe(400); // 审查点名的形态
    // POST 同路：写原语覆盖越界 JSON；RED 时曾是 200
    expect((await postAnswers("../secret", { by: "user", values: { q: "A" } })).status).toBe(400);
    expect((await postCancel("../secret", { by: "user" })).status).toBe(400);
    // 非法 id 未触达 store：越界文件原封不动
    expect(JSON.parse(readFileSync(join(DECISION_DIR(), "secret.json"), "utf8")).note).toBe("越界内容");
  });

  test("⑧b 同值重投：返回 200 且仍发 pi:decision（幂等消费裁定钉住）", async () => {
    initDecisionGate("projA");
    const rec = mkRecord();
    await postAnswers(rec.id, { by: "user", values: { q: "A" } });
    const { frames, unsub } = collectFrames();
    try {
      const res = await postAnswers(rec.id, { by: "user", values: { q: "A" } }); // 同值重投：store 去重不落盘
      expect(res.status).toBe(200);
      // 🟡 裁定：仍 emit（store 接口无法区分写入/去重，路由层不造第二份判定；前端幂等消费）
      expect(frames.filter((f) => f.type === "pi:decision")).toEqual([
        { type: "pi:decision", id: rec.id, state: "answered" },
      ]);
    } finally {
      unsub();
    }
  });
});
