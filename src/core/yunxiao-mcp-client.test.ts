// yunxiao-mcp-client.test.ts — 云效 MCP stdio 客户端三态（统一决策阶段三·任务 1）
//
// 假桩：仓内 fixture 脚本（fixtures/fake-yunxiao-mcp.mjs）spawn 模拟 JSON-RPC，
// 绝不连真实云效/MCP（全局约束）。三态是执行器歧义判定的输入（接口节钉死不得改名）：
//   ok        = 正常返回（文本含工单 id/serialNumber）
//   business  = isError 真返回 / JSON-RPC error —— 云效明确拒绝，结果确定
//   timeout   = 调用超时（默认 120s；TEAM_PI_MCP_CALL_TIMEOUT_MS 仅为测试收窄钩子）
//   transport = 进程崩溃 / spawn 失败 / 通道不可用 —— 结果未知
import { describe, test, expect, afterEach } from "bun:test";
import { join } from "node:path";
import { YunxiaoMcpClient } from "./yunxiao-mcp-client";

const FIXTURE = join(import.meta.dir, "fixtures", "fake-yunxiao-mcp.mjs");

const created: YunxiaoMcpClient[] = [];
const tracked = (): YunxiaoMcpClient => {
  const c = new YunxiaoMcpClient({ command: process.execPath, args: [FIXTURE] });
  created.push(c);
  return c;
};
afterEach(() => {
  for (const c of created.splice(0)) c.close();
  delete process.env.TEAM_PI_MCP_CALL_TIMEOUT_MS;
});

describe("YunxiaoMcpClient：三态分类（假 stdio 桩，不连外网）", () => {
  test("ok：正常返回文本（含工单 id/serialNumber）", async () => {
    const r = await tracked().call("create_work_item", { subject: "普通任务" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toContain("wfFake123");
      expect(r.text).toContain("HLKCRM-9527");
    }
  });

  test("business：isError 真返回 → ok:false kind=business（确定失败）", async () => {
    const r = await tracked().call("create_work_item", { subject: "@fake_business 任务" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe("business");
      expect(r.text).toContain("业务失败");
    }
  });

  test("timeout：调用超时 → kind=timeout（钩子收窄到 300ms）", async () => {
    process.env.TEAM_PI_MCP_CALL_TIMEOUT_MS = "300";
    const r = await tracked().call("create_work_item", { subject: "@fake_timeout 任务" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe("timeout");
      expect(r.text).toContain("超时");
    }
  });

  test("transport：进程崩溃（调用中 exit）→ kind=transport（结果未知）", async () => {
    const r = await tracked().call("create_work_item", { subject: "@fake_crash 任务" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("transport");
  });

  test("transport：spawn 失败（命令不存在）→ kind=transport", async () => {
    const c = new YunxiaoMcpClient({ command: "definitely-missing-cmd-xyz-42" });
    created.push(c);
    const r = await c.call("create_work_item", { subject: "x" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("transport");
  });

  test("白名单外工具同步拒绝（与扩展同口径：create/update/comment）", () => {
    expect(() => tracked().call("get_work_item", {})).toThrow(/只允许/);
  });

  test("close 幂等；close 后可复用（重建子进程再调用成功）", async () => {
    const c = tracked();
    const first = await c.call("create_work_item", { subject: "一轮" });
    expect(first.ok).toBe(true);
    c.close();
    c.close();
    const second = await c.call("create_work_item", { subject: "二轮" });
    expect(second.ok).toBe(true);
  });
});
