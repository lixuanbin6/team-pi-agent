// 智谱 Remote MCP 通用桥（HTTP+SSE）：endpoint/token 从连接器 env 注入。
// 复用方式：workspace.json 加 {"name":"zai-zread","path":"_shared/extensions/zai-remote-mcp.ts","enabled":true,"env":"ZAI_MCP_TOKEN","testUrl":"https://open.bigmodel.cn/api/mcp/zread/mcp"}
// 工具名前缀隔离：多个连接器可指向同一扩展、不同 env（ZAI_MCP_URL/ZAI_MCP_PREFIX）
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const URL_ = process.env.ZAI_MCP_URL ?? "";
const TOKEN = process.env.ZAI_MCP_TOKEN ?? "";
const PREFIX = process.env.ZAI_MCP_PREFIX ?? "zai";
const TIMEOUT_MS = 120_000;

type JsonRpcResp = { id?: number; result?: { tools?: { name: string; description?: string }[]; content?: { type: string; text?: string }[] }; error?: { message?: string } };

let SESSION = "";
async function rpc(method: string, params: Record<string, unknown> | undefined, id?: number): Promise<JsonRpcResp> {
	const headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
	if (SESSION) headers["Mcp-Session-Id"] = SESSION;
	const r = await fetch(URL_, {
		method: "POST", headers,
		body: JSON.stringify({ jsonrpc: "2.0", ...(id ? { id } : {}), method, ...(params ? { params } : {}) }),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!r.ok) throw new Error(`HTTP ${r.status}`);
	// zread 是有状态 MCP：initialize 响应带 Mcp-Session-Id，后续必须回传
	const sid = r.headers.get("mcp-session-id");
	if (sid) SESSION = sid;
	const raw = await r.text();
	if (!raw.trim()) return {};
	// ponytail: SSE 或纯 JSON 都兼容——取最后一个 data: 行（网关前可能有空行/id: 行）
	const dataLine = [...raw.matchAll(/^data:\s*(.+)$/gm)].pop()?.[1] ?? raw;
	return JSON.parse(dataLine) as JsonRpcResp;
}

export default function zaiRemote(pi: ExtensionAPI) {
	if (!URL_ || !TOKEN) return;
	// 工具名加连接器前缀（ZAI_MCP_PREFIX），避免多个 remote mcp 重名冲突
	const pascal = PREFIX.charAt(0).toUpperCase() + PREFIX.slice(1);

	pi.registerTool({
		name: `${PREFIX}_list_tools`,
		label: `${pascal} 能力列表`,
		description: `列出 ${PREFIX} 远程 MCP 的可用工具（先发现再调用 ${PREFIX}_call）`,
		parameters: Type.Object({}),
		execute: async () => {
			const r = await rpc("tools/list", {}, 1);
			const tools = r.result?.tools ?? [];
			return { content: [{ type: "text", text: tools.map((t) => `${t.name}: ${t.description ?? ""}`).join("\n") }] };
		},
	});

	pi.registerTool({
		name: `${PREFIX}_call`,
		label: `${pascal} 调用`,
		description: `调用 ${PREFIX} 远程 MCP 的一个工具（先 ${PREFIX}_list_tools 看有哪些）。场景：检索 ${pascal} 提供的资料。约束：tool 名与 args 结构必须先经 ${PREFIX}_list_tools 确认。禁止：未看清单盲传参数重试。`,
		parameters: Type.Object({
			tool: Type.String({ description: "工具名，如 search_doc" }),
			args: Type.Record(Type.String(), Type.Unknown(), { description: "工具参数" }),
		}),
		execute: async (_i, p) => {
			const r = await rpc("tools/call", { name: p.tool, arguments: p.args }, 2);
			if (r.error) throw new Error(r.error.message);
			const out = (r.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
			return { content: [{ type: "text", text: out.slice(0, 100_000) }] };
		},
	});
}
