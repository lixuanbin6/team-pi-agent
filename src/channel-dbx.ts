// channel-dbx.ts — DBX Web MCP（Streamable HTTP）查询工具，配置全在 workspace.json dbxChannel/webMcp 节。
// 参照 Wa-PiAgent 只读透传模式：列连接/表/结构 + 执行查询（只读由 DBX 侧 MCP 权限管理统一控制）。
import { Type } from "typebox";

const WEB_URL = process.env.DBX_WEB_URL ?? "http://localhost:4226";
const TOKEN = process.env.DBX_WEB_PASSWORD ?? "";
let sessionId: string | null = null;

async function mcpFetch(body: Record<string, unknown>): Promise<any> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		Accept: "application/json, text/event-stream",
		Authorization: `Bearer ${TOKEN}`,
	};
	if (sessionId) headers["mcp-session-id"] = sessionId;
	const resp = await fetch(`${WEB_URL}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
	const sid = resp.headers.get("mcp-session-id");
	if (sid) sessionId = sid;
	const text = await resp.text();
	// SSE 行或纯 JSON 都兼容
	for (const line of text.split("\n")) {
		if (line.startsWith("data:")) {
			try { return JSON.parse(line.slice(5).trim()); } catch {}
		}
	}
	try { return JSON.parse(text); } catch { throw new Error(`DBX MCP 响应不可解析: ${text.slice(0, 100)}`); }
}

async function ensureInit(): Promise<void> {
	if (sessionId) return;
	await mcpFetch({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "team-pi-agent", version: "0.1.0" } } });
	await mcpFetch({ jsonrpc: "2.0", method: "notifications/initialized" });
}

async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
	await ensureInit();
	const r = await mcpFetch({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: args } });
	if (r.error) throw new Error(r.error.message ?? `${name} 失败`);
	const content = r.result?.content;
	return Array.isArray(content) ? content.map((c: any) => c.text ?? "").join("\n") : JSON.stringify(r.result ?? {});
}

export function registerDbxWebTools(pi: any) {
	pi.registerTool({
		name: "dbx_list_connections",
		label: "DBX 连接列表",
		description: "列出 DBX 中配置的数据库连接（名称/类型/主机）。",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: await callTool("dbx_list_connections", {}) }], details: {} }),
	});
	pi.registerTool({
		name: "dbx_list_tables",
		label: "DBX 表列表",
		description: "列出指定连接的数据库表。",
		parameters: Type.Object({
			connection_id: Type.String({ description: "连接 ID（先 dbx_list_connections 获取）" }),
			schema: Type.Optional(Type.String({ description: "schema 名" })),
		}),
		execute: async (_id: string, params: Record<string, unknown>) => ({ content: [{ type: "text", text: await callTool("dbx_list_tables", params) }], details: {} }),
	});
	pi.registerTool({
		name: "dbx_describe_table",
		label: "DBX 表结构",
		description: "查看指定表的列结构。",
		parameters: Type.Object({
			connection_id: Type.String({ description: "连接 ID" }),
			table: Type.String({ description: "表名" }),
		}),
		execute: async (_id: string, params: Record<string, unknown>) => ({ content: [{ type: "text", text: await callTool("dbx_describe_table", params) }], details: {} }),
	});
	pi.registerTool({
		name: "dbx_execute_query",
		label: "DBX 执行查询",
		description: "在指定连接上执行 SQL 查询（只读 SELECT 优先；最多返回 1000 行）。生产库谨慎使用。",
		parameters: Type.Object({
			connection_id: Type.String({ description: "连接 ID（dbx_list_connections 获取）" }),
			sql: Type.String({ description: "SQL 语句" }),
			max_rows: Type.Optional(Type.Number({ description: "最大返回行数，默认 100" })),
		}),
		execute: async (_id: string, params: Record<string, unknown>) => ({ content: [{ type: "text", text: (await callTool("dbx_execute_query", params)).slice(0, 60_000) }], details: {} }),
	});
}
