// fake-yunxiao-mcp.mjs — 假云效 MCP stdio 桩（统一决策阶段三·任务 1，测试专用，绝不连外网）
//
// 模拟 alibabacloud-devops-mcp-server 的 JSON-RPC over stdio 行为（newline-delimited）：
// - initialize        → 正常应答（空 result）
// - notifications/*   → 无 id 通知，不应答
// - tools/call        → 按 arguments.subject 标记分流（可控返回 business/timeout/transport）：
//     含 "@fake_timeout"  → 永不应答（客户端等超时 → kind=timeout）
//     含 "@fake_crash"    → process.exit(1) 不应答（进程崩溃 → kind=transport）
//     含 "@fake_business" → isError:true 业务失败应答（isError 真返回 → kind=business）
//     其他（含无 subject 的 update/comment 调用）→ 正常应答，文本为含 id/serialNumber 的 JSON
import { createInterface } from "node:readline";

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const okText = () => JSON.stringify({ id: "wfFake123", serialNumber: "HLKCRM-9527" });

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; } // 非 JSON 行忽略（与真桩客户端解析口径一致）
  if (msg.method === "initialize") { send({ id: msg.id, result: {} }); return; }
  if (typeof msg.method === "string" && msg.method.startsWith("notifications/")) return;
  if (msg.method === "tools/call") {
    const subject = String(msg.params?.arguments?.subject ?? "");
    if (subject.includes("@fake_timeout")) return; // 永不应答，等客户端超时
    if (subject.includes("@fake_crash")) process.exit(1); // 崩溃，模拟进程被杀
    if (subject.includes("@fake_business")) {
      return send({ id: msg.id, result: { isError: true, content: [{ type: "text", text: "业务失败：字段校验不通过" }] } });
    }
    return send({ id: msg.id, result: { content: [{ type: "text", text: okText() }] } });
  }
  if (typeof msg.id === "number") send({ id: msg.id, error: { message: "unknown method" } });
});
