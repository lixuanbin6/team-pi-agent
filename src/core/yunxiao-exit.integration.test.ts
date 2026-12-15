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
import { describe, test, expect } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { yunxiaoRoutes } from "../routes/yunxiao";
import { metaRoutes } from "../routes/meta";
import { agentRoutes } from "../routes/agent";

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
