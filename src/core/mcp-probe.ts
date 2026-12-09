// mcp-probe.ts — G7 #3：MCP server tools/list 探测（连接器详情预览）。
// 复用 testMcp 的 initialize 通道扩展：initialize → notifications/initialized → tools/list（HTTP Streamable，
// JSON/SSE 双兼容响应解析）。仅支持 testUrl 型连接器；path 型本地扩展是进程内注册，无 tools/list 通道。
import type { McpConnector } from "../mcp-config";

type JsonRpcResp = { id?: number | string | null; result?: any; error?: { message?: string } };

/** HTTP JSON-RPC 单跳：SSE 行（data:）或纯 JSON 都兼容（对齐 dbx-http-mcp 通道） */
async function rpcFetch(url: string, body: Record<string, unknown>, headers: Record<string, string>): Promise<JsonRpcResp | null> {
  const resp = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`HTTP ${resp.status}：${text.slice(0, 150)}`);
  if (!text.trim()) return null; // 通知类（notifications/initialized）202 空 body
  for (const line of text.split("\n")) {
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (!payload) continue;
      try { return JSON.parse(payload); } catch { /* 继续 */ }
    }
  }
  try { return JSON.parse(text); } catch { throw new Error(`MCP 响应不可解析：${text.slice(0, 120)}`); }
}

export interface McpToolInfo { name: string; description?: string }

/** 探测连接器工具清单。返回 {ok:false, message} 而非抛错（路由层直出 200 内的失败态，UI 测试按钮同语义）。 */
export async function probeMcpTools(wfRoot: string, c: McpConnector): Promise<{ ok: boolean; message: string; tools?: McpToolInfo[] }> {
  if (!c.testUrl) {
    return { ok: false, message: `连接器 ${c.name} 是本地扩展（path=${c.path}），工具在进程内注册、无 tools/list 通道——安装预览看 POST /plugins/install 响应，生效看会话工具表` };
  }
  const headers: Record<string, string> = {};
  if (c.env) {
    const v = c.envValues?.[c.env] ?? process.env[c.env];
    if (!v) return { ok: false, message: `缺少环境变量 ${c.env}（.env 或连接器 envValues）` };
    headers.authorization = /^Bearer\s/i.test(v) ? v : `Bearer ${v}`;
  }
  // 连接器自身的 envValues（key=value 形态凭据）可带自定义头：约定 envValues.authorization 直用
  if (c.envValues?.authorization) headers.authorization = c.envValues.authorization;
  try {
    const init = await rpcFetch(c.testUrl, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "team-pi-agent", version: "0.1.0" } } }, headers);
    if (!init || init.error) return { ok: false, message: init?.error?.message ?? "initialize 无响应" };
    await rpcFetch(c.testUrl, { jsonrpc: "2.0", method: "notifications/initialized" }, headers).catch(() => null);
    const list = await rpcFetch(c.testUrl, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, headers);
    if (!list || list.error) return { ok: false, message: list?.error?.message ?? "tools/list 无响应" };
    const tools: McpToolInfo[] = (Array.isArray(list.result?.tools) ? list.result.tools : [])
      .map((t: any) => ({ name: String(t?.name ?? ""), description: typeof t?.description === "string" ? t.description.slice(0, 200) : undefined }))
      .filter((t: McpToolInfo) => t.name)
      .slice(0, 100);
    return { ok: true, message: `${tools.length} 个工具`, tools };
  } catch (e: any) {
    const msg = /timeout|timed out/i.test(String(e?.message ?? e?.name ?? "")) || e?.name === "TimeoutError" ? "连接超时（15s）——server 无响应" : e.message;
    return { ok: false, message: msg };
  }
}
