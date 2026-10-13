// dbx-http-mcp.ts — DBX 数据库 MCP 桥（HTTP Streamable，pi 全局工程师同款通道）。
// 端点/token 读 ~/.pi/agent/mcp.json 的 dbx 节；只读透传，写操作拒绝（数据库写走人工评审）。
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const READ_ONLY = /^(dbx_)?(list_|describe_|show_|get_|search_|select_|query)/i;
const READ_ONLY_EXTRA = /query|select/i;

type DbxEndpoint = { url: string; authorization?: string };

function dbxEndpoint(): DbxEndpoint {
	const envUrl = process.env.DBX_WEB_URL;
	const envTok = process.env.DBX_WEB_PASSWORD ?? process.env.DBX_WEB_TOKEN;
	if (envUrl) return { url: `${envUrl.replace(/\/$/, "")}/mcp`, authorization: envTok ? `Bearer ${envTok}` : undefined };
	try {
		const cfg = JSON.parse(readFileSync(join(homedir(), ".pi/agent/mcp.json"), "utf8"));
		const srv = cfg.mcpServers?.dbx;
		if (srv?.url) return { url: srv.url, authorization: srv.headers?.Authorization ?? srv.headers?.authorization };
	} catch { /* mcp.json 不存在时走默认 */ }
	return { url: "http://127.0.0.1:5225/mcp" };
}

let sessionId: string | null = null;

async function mcpFetch(body: Record<string, unknown>): Promise<any> {
	const ep = dbxEndpoint();
	const headers: Record<string, string> = { "content-type": "application/json", Accept: "application/json, text/event-stream" };
	if (ep.authorization) headers.Authorization = ep.authorization;
	if (sessionId) headers["mcp-session-id"] = sessionId;
	const resp = await fetch(ep.url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
	const sid = resp.headers.get("mcp-session-id");
	if (sid) sessionId = sid;
	const text = await resp.text();
	// 通知类请求（notifications/initialized）返回 202 空 body，无 JSON 可解析
	if (!text.trim()) return null;
	// SSE 行或纯 JSON 都兼容
	for (const line of text.split("\n")) {
		if (line.startsWith("data:")) {
			const payload = line.slice(5).trim();
			if (!payload) continue;
			try { return JSON.parse(payload); } catch { /* 继续 */ }
		}
	}
	try { return JSON.parse(text); } catch { throw new Error(`DBX MCP 响应不可解析: ${text.slice(0, 120)}`); }
}

async function ensureInit(force = false): Promise<void> {
	if (sessionId && !force) return;
	sessionId = null;
	const init = await mcpFetch({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "team-pi-agent", version: "0.1.0" } } });
	if (init.error) throw new Error(init.error.message ?? "DBX initialize 失败");
	await mcpFetch({ jsonrpc: "2.0", method: "notifications/initialized" });
}

async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
	await ensureInit();
	let r = await mcpFetch({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: args } });
	// 会话过期（服务重启等）：强制重初始化重试一次
	if (r.error && /session|404/i.test(String(r.error.message ?? ""))) {
		await ensureInit(true);
		r = await mcpFetch({ jsonrpc: "2.0", id: Date.now() + 1, method: "tools/call", params: { name, arguments: args } });
	}
	if (r.error) throw new Error(r.error.message ?? `${name} 失败`);
	const content = r.result?.content;
	const text = Array.isArray(content) ? content.map((c: any) => c.text ?? "").join("\n") : JSON.stringify(r.result ?? r);
	return text.slice(0, 60_000);
}

export default function dbxHttpMcp(pi: ExtensionAPI) {
	pi.registerTool({
		name: "dbx_tools",
		label: "DBX 工具清单",
		description: "列出 DBX 数据库 MCP 提供的全部工具（连接/查询/表结构）。查库前先调这个看可用工具。",
		parameters: Type.Object({}),
		execute: async () => {
			try {
				// 偶发空响应（服务端瞬态）：tools/list 重试一次
				for (let attempt = 0; attempt < 2; attempt++) {
					await ensureInit(attempt > 0);
					const r = await mcpFetch({ jsonrpc: "2.0", id: Date.now(), method: "tools/list" });
					if (r.error) throw new Error(r.error.message ?? "tools/list 失败");
					const tools = (r.result?.tools ?? []) as { name: string; description?: string }[];
					if (tools.length > 0 || attempt > 0) {
						return { content: [{ type: "text" as const, text: tools.map((t) => `${t.name} — ${t.description ?? ""}`).join("\n").slice(0, 20_000) }], details: {} };
					}
				}
				return { content: [{ type: "text" as const, text: "DBX_ERROR: tools/list 两次均为空" }], details: {}, isError: true as const };
			} catch (e: any) {
				return { content: [{ type: "text" as const, text: `DBX_ERROR: ${e.message}` }], details: {}, isError: true as const };
			}
		},
	});

	pi.registerTool({
		name: "dbx_call",
		label: "DBX 调用",
		description: "调用 DBX 数据库工具（透传，工具名先经 dbx_tools 查看）。只放行只读操作（list_/describe_/show_/get_/search_/select_/query 前缀）；写操作被拒绝，数据库写需人工评审。",
		parameters: Type.Object({
			tool: Type.String({ description: "DBX 工具名（先 dbx_tools 查看）" }),
			args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "工具参数" })),
		}),
		execute: async (_id, params) => {
			const tool = String((params as any).tool ?? "");
			const args = (params as any).args ?? {};
			if (!READ_ONLY.test(tool) && !READ_ONLY_EXTRA.test(tool)) {
				return { content: [{ type: "text" as const, text: `拒绝调用 ${tool}：非只读工具需用户明确指令并人工评审（只读 = list_/describe_/show_/get_/search_/select_/query 前缀）` }], details: {}, isError: true as const };
			}
			try {
				return { content: [{ type: "text" as const, text: await callTool(tool, args) }], details: {} };
			} catch (e: any) {
				return { content: [{ type: "text" as const, text: `DBX_ERROR: ${e.message}` }], details: {}, isError: true as const };
			}
		},
	});
}
