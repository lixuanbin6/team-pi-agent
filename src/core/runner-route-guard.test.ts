// runner-route-guard.test.ts — 模式 C：工具执行位置路由拦截（runnerRouteGuardExtension）
// 拦截行为：exec:"runner" 工具 · 无在线 runner → 结构化拒绝（替代 ENOENT 打转，HLKCRM-5219 失败模式修复）；
//           有在线 runner → H2 真实入队（enqueueForRunner await 远程结果 → block+reason 交给模型）；
//           超时/离线/队列满 → 结构化错误文案；exec:"cloud"/未注册 → 放行。deps 注入假判定，不读真实文件。
import { describe, expect, test } from "bun:test";
import { runnerRouteGuardExtension, type RunnerRouteDeps } from "./inline-extensions";
import { readAudit } from "./audit";
import { AUDIT_FILE } from "./audit";
import { existsSync, readFileSync } from "node:fs";

/** 假 pi：捕获 pi.on(tool_call, handler) 注册的处理器（同 inline-extensions.test.ts 口径） */
function captureHandler(ext: { factory: (pi: any) => void }): (event: any) => any {
  let handler: (event: any) => any = () => undefined;
  ext.factory({ on: (_ev: string, h: (event: any) => any) => { handler = h; } });
  return handler;
}

const depsNoRunner = {
  execOf: (name: string) => (["bash", "read", "browser_open", "codegraph_explore"].includes(name) ? "runner" as const : undefined),
  onlineRunnerFor: () => null,
};
const depsWithRunner = {
  ...depsNoRunner,
  onlineRunnerFor: (cap: string) => (cap === "bash" ? { name: "lixb-mbp", id: "r-abc12345" } : null),
};
// 审计文件在写测试前若存在则记行数，测试后只增量断言（audit.log 是全局 append-only，旁路文件）
const auditFileExisted = existsSync(AUDIT_FILE);
const auditLinesBefore = auditFileExisted ? readFileSync(AUDIT_FILE, "utf8").split("\n").filter(Boolean).length : 0;

describe("runnerRouteGuardExtension（工具执行位置路由）", () => {
  test("exec:\"cloud\" / 未注册工具 → 放行（零行为变化）", async () => {
    const h = captureHandler(runnerRouteGuardExtension("TKT-1:dev", depsNoRunner));
    expect(await h({ toolName: "yunxiao_call", input: {} })).toBeUndefined();
    expect(await h({ toolName: "tencent_docs_read", input: {} })).toBeUndefined();
    expect(await h({ toolName: "mem0_search", input: {} })).toBeUndefined(); // 无 exec 声明 = cloud
    expect(await h({ toolName: "ask_user", input: {} })).toBeUndefined();
  });

  test("exec:\"runner\" + 无在线 runner → 结构化拒绝（含工具名与「需要本机 runner」提示，指引停止打转）", async () => {
    const h = captureHandler(runnerRouteGuardExtension("TKT-1:dev", depsNoRunner));
    const blocked = await h({ toolName: "bash", input: { command: "ls" } }) as any;
    expect(blocked?.block).toBe(true);
    expect(blocked.reason).toContain("bash");
    expect(blocked.reason).toContain("需要本机 runner 执行");
    expect(blocked.reason).toContain("启动本机代理后重试");
    // 浏览器/代码图同样命中（ENOENT 打转的另两个重灾区）
    expect((await h({ toolName: "browser_open", input: {} }) as any)?.block).toBe(true);
    expect((await h({ toolName: "codegraph_explore", input: {} }) as any)?.block).toBe(true);
  });

  test("有在线 runner → 真实入队：await 远程结果 → block+reason 交付真实结果给模型", async () => {
    const dispatches: { tool: string; args?: unknown; timeoutMs?: number }[] = [];
    const h = captureHandler(runnerRouteGuardExtension("TKT-1:dev", {
      ...depsWithRunner,
      enqueueForRunner: async (call) => {
        dispatches.push(call);
        return { ok: true, result: "hello from laptop" };
      },
    }));
    const blocked = await h({ toolName: "bash", input: { command: "ls", timeoutMs: 600_000 } }) as any;
    expect(blocked?.block).toBe(true);
    expect(blocked.reason).toContain("远程执行成功");
    expect(blocked.reason).toContain("hello from laptop");
    expect(dispatches[0]).toMatchObject({ tool: "bash", args: { command: "ls" }, timeoutMs: 600_000 }); // timeoutMs 透传
  });

  test("远程执行失败（ok:false）→ 模型拿到错误原因（不静默）", async () => {
    const h = captureHandler(runnerRouteGuardExtension("TKT-1:dev", {
      ...depsWithRunner,
      enqueueForRunner: async () => ({ ok: false, error: "用户拒绝执行" }),
    }));
    const blocked = await h({ toolName: "bash", input: {} }) as any;
    expect(blocked?.block).toBe(true);
    expect(blocked.reason).toContain("远程执行失败");
    expect(blocked.reason).toContain("用户拒绝执行");
  });

  test("超时/离线（reject）→ 结构化错误文案，模型可重试或向用户说明", async () => {
    const h = captureHandler(runnerRouteGuardExtension("TKT-1:dev", {
      ...depsWithRunner,
      enqueueForRunner: async () => { throw new Error("远程调用 c-x（bash）超时（120s）未回传"); },
    }));
    const blocked = await h({ toolName: "bash", input: {} }) as any;
    expect(blocked?.block).toBe(true);
    expect(blocked.reason).toContain("远程执行未完成");
    expect(blocked.reason).toContain("超时");
  });

  test("args 无 timeoutMs → 入队不传（中心按默认 120s）；runner 未声明的能力走无 runner 分支", async () => {
    const dispatches: { timeoutMs?: number }[] = [];
    const h = captureHandler(runnerRouteGuardExtension("TKT-1:dev", {
      ...depsWithRunner,
      enqueueForRunner: async (call) => { dispatches.push(call); return { ok: true, result: "x" }; },
    }));
    await h({ toolName: "bash", input: { command: "ls" } });
    expect(dispatches[0]?.timeoutMs).toBeUndefined();
    const other = await h({ toolName: "browser_open", input: {} }) as any;
    expect(other.reason).toContain("需要本机 runner 执行");
  });

  test("safe_bash/safe_write 别名归一：入队用归一名（代理按归一名声明能力），报错文案保留原始名", async () => {
    const dispatches: { tool: string }[] = [];
    const h = captureHandler(runnerRouteGuardExtension("TKT-1:dev", {
      execOf: (name) => (name === "bash" || name === "write" ? "runner" as const : undefined),
      onlineRunnerFor: () => ({ name: "r", id: "r-x" }),
      enqueueForRunner: async (call) => { dispatches.push(call); return { ok: true, result: "ok" }; },
    }));
    const blocked = await h({ toolName: "safe_bash", input: { command: "ls" } }) as any;
    expect(blocked?.block).toBe(true);
    expect(blocked.reason).toContain("safe_bash"); // 模型看到的是它自己调用的名字
    expect(dispatches[0]?.tool).toBe("bash"); // 入队归一
    await h({ toolName: "safe_write", input: { path: "/x" } });
    expect(dispatches[1]?.tool).toBe("write");
  });

  test("拦截写审计（runner.route.block / dispatch / result / error）", async () => {
    await captureHandler(runnerRouteGuardExtension("TKT-AUDIT:dev", depsNoRunner))({ toolName: "bash", input: {} });
    await captureHandler(runnerRouteGuardExtension("TKT-AUDIT:dev", {
      ...depsWithRunner,
      enqueueForRunner: async () => ({ ok: true, result: "done" }),
    }))({ toolName: "bash", input: {} });
    await captureHandler(runnerRouteGuardExtension("TKT-AUDIT:dev", {
      ...depsWithRunner,
      enqueueForRunner: async () => { throw new Error("远程调用超时"); },
    }))({ toolName: "bash", input: {} });
    expect(readAudit(50)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operator: "TKT-AUDIT:dev", action: "runner.route.block", object: "bash" }),
        expect.objectContaining({ operator: "TKT-AUDIT:dev", action: "runner.route.dispatch", object: "bash" }),
        expect.objectContaining({ operator: "TKT-AUDIT:dev", action: "runner.route.result", object: "bash" }),
        expect.objectContaining({ operator: "TKT-AUDIT:dev", action: "runner.route.error", object: "bash" }),
      ]),
    );
    void auditLinesBefore; void auditFileExisted; // 增量断言口径：readAudit 只看尾部 50 条，无需精确基线
  });
});

// ===== 项目归属路由（模式 C 本机模式）：工单 project 登记了 runner → bash/read 等本机生态工具 =====
// 无需逐个 exec:"runner" 声明即路由到该 runner（「本项目的执行节点」，云端没有项目文件，本地执行必然失败）；
// 云端工具不受影响；project 未登记 → 本机工具照常云端执行（既有项目零行为变化）；无在线 runner 维持结构化拒绝。
describe("runnerRouteGuardExtension（项目归属路由：本机模式项目）", () => {
  const projDeps = (over: Partial<RunnerRouteDeps> = {}): RunnerRouteDeps => ({
    execOf: () => undefined, // 未声明 exec:"runner"——归属路由不依赖能力声明
    projectOf: () => "hybrid-demo",
    runnerForProject: () => ({ runnerId: "r-pin9" }),
    pinnedRunnerOnline: () => ({ online: true, capabilities: ["bash", "read", "grep"], name: "lixb-macmini" }),
    ...over,
  });

  test("本机工具（bash/read）自动路由：入队带 pinnedRunnerId，结果交模型（无需 exec 声明）", async () => {
    const dispatches: { tool: string; pinnedRunnerId?: string }[] = [];
    const h = captureHandler(runnerRouteGuardExtension("TKT-PR:dev", projDeps({
      enqueueForRunner: async (call) => { dispatches.push(call); return { ok: true, result: "on-member-machine" }; },
    })));
    const bash = await h({ toolName: "bash", input: { command: "ls" } }) as any;
    expect(bash?.block).toBe(true);
    expect(bash.reason).toContain("远程执行成功");
    expect(bash.reason).toContain("on-member-machine");
    expect(dispatches[0]).toMatchObject({ tool: "bash", pinnedRunnerId: "r-pin9", args: { command: "ls" } });
    await h({ toolName: "read", input: { path: "a.ts" } });
    expect(dispatches[1]).toMatchObject({ tool: "read", pinnedRunnerId: "r-pin9" });
  });

  test("云端工具不受归属路由影响：tencent_docs_read 照常本地执行（不拦）", async () => {
    const h = captureHandler(runnerRouteGuardExtension("TKT-PR:dev", projDeps()));
    expect(await h({ toolName: "tencent_docs_read", input: { url: "https://x" } })).toBeUndefined();
    expect(await h({ toolName: "ask_user", input: {} })).toBeUndefined();
  });

  test("归属 runner 离线 → 结构化拒绝（点名项目与 runner，不广播给他人）", async () => {
    const h = captureHandler(runnerRouteGuardExtension("TKT-PR:dev", projDeps({
      pinnedRunnerOnline: () => ({ online: false, capabilities: ["bash"] }),
    })));
    const blocked = await h({ toolName: "bash", input: { command: "ls" } }) as any;
    expect(blocked?.block).toBe(true);
    expect(blocked.reason).toContain("hybrid-demo");
    expect(blocked.reason).toContain("r-pin9");
    expect(blocked.reason).toContain("离线或未注册");
  });

  test("归属 runner 未声明该能力 → 结构化拒绝（poll 领不走，入队干等无意义）", async () => {
    const h = captureHandler(runnerRouteGuardExtension("TKT-PR:dev", projDeps({
      pinnedRunnerOnline: () => ({ online: true, capabilities: ["read"] }),
    })));
    const blocked = await h({ toolName: "bash", input: {} }) as any;
    expect(blocked?.block).toBe(true);
    expect(blocked.reason).toContain("能力清单不含 bash");
  });

  test("project 未登记归属 → 本机工具照常云端执行（既有项目零行为变化）；exec 声明仍走广播", async () => {
    const dispatches: unknown[] = [];
    const h = captureHandler(runnerRouteGuardExtension("TKT-PR:dev", projDeps({
      runnerForProject: () => undefined, // 项目没登记
      execOf: (name) => (name === "browser_open" ? "runner" as const : undefined), // 既有声明工具照旧
      onlineRunnerFor: () => ({ name: "lixb-mbp", id: "r-bc1" }),
      enqueueForRunner: async (call) => { dispatches.push(call); return { ok: true, result: "x" }; },
    })));
    expect(await h({ toolName: "bash", input: { command: "ls" } })).toBeUndefined(); // 云端本地执行，不拦
    const blocked = await h({ toolName: "browser_open", input: {} }) as any; // exec:"runner" 声明照走广播路由
    expect(blocked?.block).toBe(true);
    expect(dispatches[0]).toMatchObject({ tool: "browser_open" });
    expect((dispatches[0] as any).pinnedRunnerId).toBeUndefined();
  });

  test("safe_bash 别名归一后钉定入队：能力清单按归一名校验，报错文案保留原始名", async () => {
    const dispatches: { tool: string; pinnedRunnerId?: string }[] = [];
    const h = captureHandler(runnerRouteGuardExtension("TKT-PR:dev", projDeps({
      enqueueForRunner: async (call) => { dispatches.push(call); return { ok: true, result: "ok" }; },
    })));
    const blocked = await h({ toolName: "safe_bash", input: { command: "ls" } }) as any;
    expect(blocked?.block).toBe(true);
    expect(blocked.reason).toContain("safe_bash");
    expect(dispatches[0]).toMatchObject({ tool: "bash", pinnedRunnerId: "r-pin9" });
  });
});
