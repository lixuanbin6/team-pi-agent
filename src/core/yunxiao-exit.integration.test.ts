// yunxiao-exit.integration.test.ts — 统一决策阶段三·任务 4：旧入口死透集成断言
//
// 六条断言逐字覆盖 task-4-brief 步骤 1：
// ①扩展注册后工具列表无 yunxiao_create_task/yunxiao_update_task/yunxiao_create_comment
//   （扩展源文件物理删除 = 注册源不复存在；扩展目录源码扫描防复活）；
// ②POST /yunxiao/confirm 404（路由键不存在 = 内核分派回落 404，与既有路由测试同语义）；
// ③POST /ask 含「确认创建」不再触发任何 env 签发（YUNXIAO_TOKEN_UNTIL 不出现）；
// ④GET /yunxiao/state、GET /yunxiao/draft 404；
// ⑤/yunxiao/children 仍 200（只读保留）；
// ⑥grep 断言（测试内 fs 读源码目录）：YUNXIAO_TOKEN_UNTIL/YUNXIAO_WRITE_DRAFT 全仓零读写点。
// 隔离：不连真实云效（children 用非云效编号短路返回）；env 变更 finally 复原。
import { describe, test, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { yunxiaoRoutes } from "../routes/yunxiao";
import { metaRoutes } from "../routes/meta";
import { agentRoutes } from "../routes/agent";
import { decisionsRoutes } from "../routes/decisions";
import { withRouteParam, type RouteTable } from "../routes/types";
import {
  createDecisionRecord, loadDecisionRecord, cancelDecision, setClock, serviceNow,
  type DecisionItem, type DecisionRecord,
} from "./decision-store";
import { initDecisionGate, __resetDecisionGateForTest } from "./decision-gate";
import { approveItems, checkActionAllowed } from "./decision-authz";
import { setApproveAllowlist } from "./decision-accounts";
import { DECISION_DIR } from "./paths";
import { executeApprovedBatch, __setBatchClientFactoryForTest } from "./yunxiao-exec";
import type { McpCallResult } from "./yunxiao-mcp-client";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const EXT_DIR = join(REPO_ROOT, "pi-workflows-bootstrap", "extensions");
const WRITE_TOOLS = ["yunxiao_create_task", "yunxiao_update_task", "yunxiao_create_comment"];

/** 递归收集目录下文本源码文件（跳 node_modules/dist 与非文本后缀） */
const walkSources = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walkSources(p, out);
    else if (/\.(ts|tsx|js|jsx|mjs|json|css|html|sh)$/.test(name)) out.push(p);
  }
  return out;
};

describe("云效旧入口退出（阶段三·任务 4）", () => {
  test("①扩展注册后无 yunxiao_create_task/yunxiao_update_task/yunxiao_create_comment 写工具", () => {
    // 注册源文件已物理删除 → 三个写工具无处注册
    expect(existsSync(join(EXT_DIR, "yunxiao-write.ts"))).toBe(false);
    expect(existsSync(join(EXT_DIR, "yunxiao-write.test.ts"))).toBe(false);
    expect(existsSync(join(EXT_DIR, "yunxiao-write.business-error.test.ts"))).toBe(false);
    // 扩展目录任何源码不得再出现写工具注册名（防复活面）；只读 yunxiao-mcp.ts 不受影响
    const offenders = walkSources(EXT_DIR)
      .map((f) => ({ f, src: readFileSync(f, "utf8") }))
      .filter(({ src }) => WRITE_TOOLS.some((t) => src.includes(t)))
      .map(({ f }) => f);
    expect(offenders).toEqual([]);
  });

  test("②POST /yunxiao/confirm 路由不存在（分派回落 404）", () => {
    const rt = yunxiaoRoutes({
      yxChildCache: new Map(),
      syncYunxiaoStatus: async () => ({ ok: true, message: "" }),
      ticketOf: () => undefined,
    });
    expect(rt["POST /yunxiao/confirm"]).toBeUndefined();
    expect(rt["POST /yunxiao/discard"]).toBeUndefined();
  });

  test("③POST /ask 含「确认创建」不再触发 env 签发（YUNXIAO_TOKEN_UNTIL 不出现）", async () => {
    const prevDraft = process.env.YUNXIAO_WRITE_DRAFT;
    const prevUntil = process.env.YUNXIAO_TOKEN_UNTIL;
    process.env.YUNXIAO_WRITE_DRAFT = JSON.stringify({ tool: "create_work_item", args: { subject: "x" }, at: new Date().toISOString() });
    delete process.env.YUNXIAO_TOKEN_UNTIL;
    let resolved = "";
    const ag = {
      pendingAsks: new Map([["a1", { key: "t-1", question: "?", recordId: undefined, resolve: (v: string) => { resolved = v; }, timer: setTimeout(() => {}, 60_000) }]]),
    } as any;
    try {
      const rt = agentRoutes({ ag });
      const res = await rt["POST /ask"](new Request("http://x/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "a1", answer: "确认创建" }),
      }));
      expect(res.status).toBe(200);
      // 字句不签发：写窗口令牌不得出现；agent 收到的是用户原话，不是放行文案
      expect(process.env.YUNXIAO_TOKEN_UNTIL).toBeUndefined();
      expect(resolved).toBe("确认创建");
    } finally {
      clearTimeout((ag.pendingAsks.get("a1") as any)?.timer);
      if (prevDraft === undefined) delete process.env.YUNXIAO_WRITE_DRAFT; else process.env.YUNXIAO_WRITE_DRAFT = prevDraft;
      if (prevUntil === undefined) delete process.env.YUNXIAO_TOKEN_UNTIL; else process.env.YUNXIAO_TOKEN_UNTIL = prevUntil;
    }
  });

  test("④GET /yunxiao/state、GET /yunxiao/draft 路由不存在（分派回落 404）", () => {
    const rt = metaRoutes({ currentWorkspace: () => "x", workspaceFile: () => "", memCfgCurrent: () => null });
    expect(rt["GET /yunxiao/state"]).toBeUndefined();
    expect(rt["GET /yunxiao/draft"]).toBeUndefined();
  });

  test("⑤/yunxiao/children 仍 200（只读保留）", async () => {
    const rt = yunxiaoRoutes({
      yxChildCache: new Map(),
      syncYunxiaoStatus: async () => ({ ok: true, message: "" }),
      ticketOf: () => undefined,
    });
    const res = await rt["GET /yunxiao/children"](new Request("http://x/yunxiao/children?id=t-1"));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: unknown[] }).items).toEqual([]);
  });

  test("⑥YUNXIAO_TOKEN_UNTIL/YUNXIAO_WRITE_DRAFT 全仓源码零读写点", () => {
    // 维护约定（任务 4 遗留关闭，修复循环第 1 轮）：
    // ① scanDirs 是手动清单：新增顶层源码目录（如新包/新子项目）必须手动加入——
    //    下方 existsSync 对不存在的目录静默跳过，漏加 = 该目录永不参与防复活扫描；
    // ② 勿把 docs/、.superpowers/ 加进扫描面：文档/账本/简报会引用 env 名作记录，
    //    入扫 = 断言文本自炸假阳性（同 self 排除逻辑无法覆盖全部文档文件）。
    const scanDirs = ["src", "pi-workflows-bootstrap", "web/src", "scripts", "electron"]
      .map((d) => join(REPO_ROOT, d))
      .filter((d) => existsSync(d));
    const self = import.meta.path; // 排除本测试文件：断言文本自身含 env 名，不算读写点
    const hits = scanDirs
      .flatMap((d) => walkSources(d))
      .filter((f) => f !== self)
      .map((f) => ({ f, src: readFileSync(f, "utf8") }))
      .filter(({ src }) => /YUNXIAO_TOKEN_UNTIL|YUNXIAO_WRITE_DRAFT/.test(src))
      .map(({ f }) => f);
    expect(hits).toEqual([]);
  });
});

// ==================== 借权矩阵（阶段三·任务 5） ====================
//
// 四格复验（规格通过条件原文：一个批次一次确认；另一个任务、否定句、旧入口、改方案均不能借权）：
// ⑦另一任务记录的批准不能驱动本批次——checkActionAllowed 按 record 隔离（approval 挂记录），
//   执行器入口 / 路由 / 逐项闸三道全链拒绝，假客户端只收到本记录自己的发起；
// ⑧改方案（planVersion 变更）后旧 approval 失效——改方案 = 关闭旧请求（cancel，规格：
//   「修改方案先关闭旧请求并保留反馈，再展示差异和新版本」）+ 以新 planVersion 重建差异清单：
//   旧批准盘上保留（审计可见）但不再放行任何动作，新记录不继承、须重新显式批准；
// ⑨否定句回答零签发——/ask 答「暂不确认创建」（含旧子串「确认创建」，旧代码会据此代签发）→
//   全库扫描无任何记录产生 approval、零 MCP 调用；授权仅来自 POST approve 显式动作；
// ⑩旧 confirm 路由 404 复验——任务④已钉路由键缺席（上组②④），此处按 kernel 分派回落语义
//   （kernel.ts：h ? h(pathReq) : new Response("not found", { status: 404 })）复验 HTTP 404。
//
// 隔离：临时 TEAM_PI_DECISION_DIR + 冻结时钟 + 假 MCP 客户端（进程内，不连外网）；
// afterEach 复位注入工厂，afterAll 复位写闸与时钟（不泄漏给后续测试文件）。
const NOW5 = 1_752_000_000_000;

describe("借权矩阵（阶段三·任务 5：另一任务/改方案/否定句/旧入口 均不能借权）", () => {
  let rt: RouteTable;

  /** 种子存活账号+名单（decision-authz.test.ts 同款惯例）：operator "alice" ↔ 编号 "da-1" */
  const seedApprover = () => {
    mkdirSync(DECISION_DIR(), { recursive: true });
    writeFileSync(join(DECISION_DIR(), "accounts.json"), JSON.stringify({ alice: { id: "da-1", createdAt: 0 } }));
    setApproveAllowlist("projA", ["da-1"]);
  };
  const batchItem = (itemId: string): DecisionItem =>
    ({ itemId, kind: "yunxiao.create", title: `云效任务-${itemId}`, payload: {}, status: "pending" });
  const mkBatch = (
    items: DecisionItem[],
    over: { task?: string; planVersion?: number } = {},
  ): DecisionRecord =>
    createDecisionRecord({
      planVersion: over.planVersion ?? 3,
      workspace: "projA",
      accountId: "da-1",
      origin: { task: over.task ?? "T-A", session: "conv-t5", step: "confirm" },
      source: "web",
      deadlineAt: NOW5 + 48 * 3600_000,
      items,
    });

  /** 进程内假 MCP 客户端：记录调用、恒返成功（可解析出工单编号），不连外网 */
  const fakeClient = () => {
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    const c = {
      calls,
      closed: false,
      call: async (tool: string, args: Record<string, unknown>): Promise<McpCallResult> => {
        calls.push({ tool, args });
        return { ok: true, text: JSON.stringify({ id: "wf-t5-1" }) };
      },
      close: () => { c.closed = true; },
    };
    return c;
  };
  /** 轮询等待异步执行器推进（批准即执行不阻塞 HTTP） */
  const waitFor = async (cond: () => boolean, ms = 3000): Promise<void> => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error("waitFor 超时：执行器未在预期时间内推进 item 状态");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const post = (path: string, id: string, body?: unknown) =>
    rt[path === "approve" ? "POST /decisions/:id/approve" : path === "run" ? "POST /decisions/:id/run" : "POST /decisions/:id/cancel"](
      withRouteParam(
        new Request(`http://x/decisions/${id}/${path}`, {
          method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
        }),
        "id", id,
      ),
    );

  beforeEach(() => {
    process.env.TEAM_PI_DECISION_DIR = mkdtempSync(join(tmpdir(), "dec-t5-"));
    __resetDecisionGateForTest();
    setClock(() => NOW5);
    initDecisionGate("projA");
    seedApprover();
    rt = decisionsRoutes();
  });
  afterEach(() => { __setBatchClientFactoryForTest(null); }); // 防注入泄漏（decisions.test.ts 同款）
  afterAll(() => {
    __resetDecisionGateForTest(); // 不把已领取的决策写闸泄漏给后续测试文件
    setClock(() => Date.now());   // 不把冻结时钟泄漏给后续测试文件
  });

  test("⑦另一任务记录的批准不能驱动本批次（checkActionAllowed 按 record 隔离，三道闸全链拒绝）", async () => {
    const a = mkBatch([batchItem("it-1")], { task: "T-A" });
    const b = mkBatch([batchItem("it-2")], { task: "T-B" }); // 同 workspace（projA），另一任务
    expect(a.workspace).toBe(b.workspace);
    const fake = fakeClient();
    __setBatchClientFactoryForTest(() => fake);
    // A 的批准（显式动作）只驱动 A：批准即执行，异步推进至 done
    expect((await post("approve", a.id, { by: "alice" })).status).toBe(200);
    expect(loadDecisionRecord(b.id)?.approval).toBeNull(); // B 无自己的批准
    expect(loadDecisionRecord(a.id)?.approval?.itemIds).toEqual(["it-1"]); // 批准只挂 A 自己的记录
    await waitFor(() => loadDecisionRecord(a.id)?.items[0]?.status === "done"); // A 的批准只驱动 A
    // A 的批准到不了 B——三道闸逐一复验：
    expect(checkActionAllowed(loadDecisionRecord(b.id)!, "it-2", { kind: "yunxiao.create" })) // 执行时逐项闸
      .toEqual({ allowed: false, reason: "no-approval" });
    await expect(executeApprovedBatch(b.id)).rejects.toThrow("无批准"); // 执行器入口闸
    expect((await post("run", b.id)).status).toBe(423); // 路由闸（无 approval → 423）
    // 全程假客户端只收到 A 自己的一次发起（另一任务零借用、零调用）
    expect(fake.calls.map((c) => c.tool)).toEqual(["create_work_item"]);
    expect(fake.calls[0].args.subject).toBe("云效任务-it-1");
  });

  test("⑧改方案（planVersion 变更）后旧 approval 失效：关闭旧请求 + 新版本不继承批准", async () => {
    const old = mkBatch([batchItem("it-1")], { task: "T-A", planVersion: 3 });
    expect(approveItems(old.id, "da-1", ["it-1"], serviceNow())).toBe(true);
    expect(checkActionAllowed(loadDecisionRecord(old.id)!, "it-1", { kind: "yunxiao.create" })).toEqual({ allowed: true }); // 前置：批准有效
    const fake = fakeClient();
    __setBatchClientFactoryForTest(() => fake);
    // 改方案（规格：修改方案先关闭旧请求并保留反馈，再展示差异和新版本）：关闭旧请求 → 新 planVersion 重建差异清单
    expect((await post("cancel", old.id, { by: "alice", reason: "改方案：planVersion 3→4" })).status).toBe(200);
    const fresh = mkBatch([batchItem("it-1"), batchItem("it-2")], { task: "T-A", planVersion: 4 });
    // 旧批准盘上保留（审计可见：谁、何时、批过什么）但不再放行任何动作
    expect(loadDecisionRecord(old.id)?.approval?.itemIds).toEqual(["it-1"]);
    expect(checkActionAllowed(loadDecisionRecord(old.id)!, "it-1", { kind: "yunxiao.create" }))
      .toEqual({ allowed: false, reason: "cancelled" });
    expect((await post("run", old.id)).status).toBe(423);     // 旧授权不能再驱动执行
    expect((await post("approve", old.id, { by: "alice" })).status).toBe(423); // 取消后不再签发新授权
    // 新版本记录不继承：无批准 → no-approval，执行器拒绝且零调用（改方案不能借旧权）
    expect(checkActionAllowed(loadDecisionRecord(fresh.id)!, "it-1", { kind: "yunxiao.create" }))
      .toEqual({ allowed: false, reason: "no-approval" });
    await expect(executeApprovedBatch(fresh.id)).rejects.toThrow("无批准");
    expect(fake.calls).toEqual([]);
    // 新版本须重新显式批准；新批准独立签发、只对本记录生效
    expect(approveItems(fresh.id, "da-1", ["it-1"], serviceNow())).toBe(true);
    expect(loadDecisionRecord(fresh.id)?.approval?.by).toBe("da-1");
    expect(loadDecisionRecord(old.id)?.approval).not.toBeNull(); // 旧批准不回写、不转移
  });

  test("⑨否定句回答零签发：/ask 答「暂不确认创建」→ 全库无任何 approved 记录产生", async () => {
    const batch = mkBatch([batchItem("it-1")], { task: "T-A" });
    const fake = fakeClient();
    __setBatchClientFactoryForTest(() => fake);
    let resolved = "";
    const ag = {
      pendingAsks: new Map([["a9", {
        key: "t-9", question: "是否创建这批云效任务？", recordId: batch.id,
        resolve: (v: string) => { resolved = v; }, timer: setTimeout(() => {}, 60_000),
      }]]),
    } as any;
    try {
      const art = agentRoutes({ ag });
      // 「暂不确认创建」含旧子串「确认创建」——旧代码会据此代签发写窗口；阶段三字句永不签发授权
      const res = await art["POST /ask"](new Request("http://x/ask", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "a9", answer: "暂不确认创建" }),
      }));
      expect(res.status).toBe(200);
      expect(resolved).toBe("暂不确认创建"); // agent 收到用户原话，不是放行文案
      // 答案经 ask 桥落盘（answers 有值），但授权零签发：全库扫描无任何记录产生 approval
      const saved = loadDecisionRecord(batch.id)!;
      expect(saved.answers?.values?.answer).toBe("暂不确认创建");
      const files = readdirSync(join(DECISION_DIR(), "records")).filter((f) => f.endsWith(".json"));
      expect(files.length).toBeGreaterThanOrEqual(1);
      for (const f of files) {
        expect(loadDecisionRecord(f.replace(/\.json$/, ""))?.approval ?? null).toBeNull();
      }
      expect(fake.calls).toEqual([]); // 否定句零 MCP 调用（无任何执行发生）
    } finally {
      clearTimeout((ag.pendingAsks.get("a9") as any)?.timer);
    }
  });

  test("⑩旧 confirm 路由 404 复验（任务④已钉路由键缺席；按 kernel 分派回落语义复验 HTTP 404）", async () => {
    // kernel.ts 分派回落原语义：h ? h(pathReq) : new Response("not found", { status: 404 })
    const dispatch = async (table: RouteTable, key: string): Promise<Response> => {
      const h = (table as Record<string, (req: Request) => Promise<Response> | Response>)[key];
      return h
        ? h(new Request(`http://x${key.slice(4)}`, { method: key.slice(0, 3) }))
        : new Response("not found", { status: 404 });
    };
    const yx = yunxiaoRoutes({
      yxChildCache: new Map(),
      syncYunxiaoStatus: async () => ({ ok: true, message: "" }),
      ticketOf: () => undefined,
    });
    expect((await dispatch(yx, "POST /yunxiao/confirm")).status).toBe(404);
    expect((await dispatch(yx, "POST /yunxiao/discard")).status).toBe(404);
    const meta = metaRoutes({ currentWorkspace: () => "x", workspaceFile: () => "", memCfgCurrent: () => null });
    expect((await dispatch(meta, "GET /yunxiao/state")).status).toBe(404);
    expect((await dispatch(meta, "GET /yunxiao/draft")).status).toBe(404);
    // 对照组：只读保留路径仍 200（404 只落在已删除的旧确认入口上）
    expect((await dispatch(yx, "GET /yunxiao/children")).status).toBe(200);
  });
});
