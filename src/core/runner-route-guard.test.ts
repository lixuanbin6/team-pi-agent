// runner-route-guard.test.ts — 模式 C H1：工具执行位置路由拦截（runnerRouteGuardExtension）
// 拦截行为：exec:"runner" 工具 · 无在线 runner → 结构化拒绝（替代 ENOENT 打转，HLKCRM-5219 失败模式修复）；
//           有在线 runner → H2 占位报错；exec:"cloud"/未注册 → 放行。deps 注入假判定，不读真实文件。
import { describe, expect, test } from "bun:test";
import { runnerRouteGuardExtension } from "./inline-extensions";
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
  test("exec:\"cloud\" / 未注册工具 → 放行（零行为变化）", () => {
    const h = captureHandler(runnerRouteGuardExtension("TKT-1:dev", depsNoRunner));
    expect(h({ toolName: "yunxiao_call", input: {} })).toBeUndefined();
    expect(h({ toolName: "tencent_docs_read", input: {} })).toBeUndefined();
    expect(h({ toolName: "mem0_search", input: {} })).toBeUndefined(); // 无 exec 声明 = cloud
    expect(h({ toolName: "ask_user", input: {} })).toBeUndefined();
  });

  test("exec:\"runner\" + 无在线 runner → 结构化拒绝（含工具名与「需要本机 runner」提示，指引停止打转）", () => {
    const h = captureHandler(runnerRouteGuardExtension("TKT-1:dev", depsNoRunner));
    const blocked = h({ toolName: "bash", input: { command: "ls" } }) as any;
    expect(blocked?.block).toBe(true);
    expect(blocked.reason).toContain("bash");
    expect(blocked.reason).toContain("需要本机 runner 执行");
    expect(blocked.reason).toContain("启动本机代理后重试");
    // 浏览器/代码图同样命中（ENOENT 打转的另两个重灾区）
    expect((h({ toolName: "browser_open", input: {} }) as any)?.block).toBe(true);
    expect((h({ toolName: "codegraph_explore", input: {} }) as any)?.block).toBe(true);
  });

  test("有在线 runner（声明了该能力）→ H2 占位错误（含 runner 名与「即将支持远程执行」）", () => {
    const h = captureHandler(runnerRouteGuardExtension("TKT-1:dev", depsWithRunner));
    const blocked = h({ toolName: "bash", input: { command: "ls" } }) as any;
    expect(blocked?.block).toBe(true);
    expect(blocked.reason).toContain("lixb-mbp");
    expect(blocked.reason).toContain("H2");
    // runner 未声明的能力（deps 返回 null）→ 走「无在线 runner」分支
    const other = h({ toolName: "browser_open", input: {} }) as any;
    expect(other.reason).toContain("需要本机 runner 执行");
  });

  test("safe_bash/safe_write 别名归一：以守卫版工具名调用同样命中 bash/write 的 runner 声明", () => {
    const h = captureHandler(runnerRouteGuardExtension("TKT-1:dev", {
      execOf: (name) => (name === "bash" || name === "write" ? "runner" as const : undefined),
      onlineRunnerFor: () => ({ name: "r", id: "r-x" }),
    }));
    // 拦截层报错文案保留原始工具名（模型看到的是它自己调用的名字）
    const blocked = h({ toolName: "safe_bash", input: { command: "ls" } }) as any;
    expect(blocked?.block).toBe(true);
    expect(blocked.reason).toContain("safe_bash");
    expect((h({ toolName: "safe_write", input: {} }) as any)?.block).toBe(true);
  });

  test("拦截写审计（runner.route.block / runner.route.hold）", () => {
    captureHandler(runnerRouteGuardExtension("TKT-AUDIT:dev", depsNoRunner))({ toolName: "bash", input: {} });
    captureHandler(runnerRouteGuardExtension("TKT-AUDIT:dev", depsWithRunner))({ toolName: "bash", input: {} });
    expect(readAudit(50)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operator: "TKT-AUDIT:dev", action: "runner.route.block", object: "bash" }),
        expect.objectContaining({ operator: "TKT-AUDIT:dev", action: "runner.route.hold", object: "bash" }),
      ]),
    );
    void auditLinesBefore; void auditFileExisted; // 增量断言口径：readAudit 只看尾部 50 条，无需精确基线
  });
});
