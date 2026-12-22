import { Type } from "typebox";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MCP_URL = "https://docs.qq.com/openapi/mcp";
const MAX_RESULT_CHARS = 120_000;
const READ_WORDS = /(^|[-_.])(get|read|search|list|find|export|content|document)([-_.]|$)/i;
const WRITE_WORDS = /(^|[-_.])(create|add|update|edit|delete|remove|move|copy|rename|permission|share|grant|revoke)([-_.]|$)/i;
const URL_KEYS = /(^|_)(url|uri|link|document|doc)(_|$)/i;

type JsonObject = Record<string, unknown>;
type McpResponse = {
	result?: JsonObject;
	error?: { code?: number; message?: string };
};
type McpTool = {
	name: string;
	description?: string;
	inputSchema?: { properties?: Record<string, { type?: string }>; required?: string[] };
};

type McpClient = {
	call(method: string, params?: JsonObject): Promise<McpResponse>;
};

function getToken(): string | undefined {
	// D-2 凭据保险箱：kernel 经 globalThis 桥注入团队设置值（secrets 优先，.env 兜底）
	type SecretBridge = { getTencentDocsToken: () => string | null };
	const bridge = (globalThis as Record<symbol, Record<string, unknown>>)[Symbol.for("__team_pi_secret_bridge__")] as SecretBridge | null;
	const fromBridge = bridge?.getTencentDocsToken?.() ?? null;
	const token = (fromBridge ?? process.env.TENCENT_DOCS_TOKEN ?? "").trim();
	if (!token) return undefined;
	return /^Bearer\s+/i.test(token) ? token : `Bearer ${token}`;
}

function assertTencentDocsUrl(url: string): void {
	const parsed = new URL(url);
	if (parsed.protocol !== "https:" || parsed.hostname !== "docs.qq.com") {
		throw new Error("Only https://docs.qq.com document URLs are allowed");
	}
}

function parseSse(text: string): McpResponse | undefined {
	const data = text
		.split(/\r?\n/)
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(5).trim())
		.filter(Boolean)
		.at(-1);
	if (!data) return undefined;
	try {
		return JSON.parse(data) as McpResponse;
	} catch {
		return undefined;
	}
}

async function createClient(): Promise<McpClient> {
	const token = getToken();
	if (!token) throw new Error("TENCENT_DOCS_TOKEN is not configured");

	let sessionId: string | undefined;
	let nextId = 1;

	async function request(body: JsonObject): Promise<McpResponse> {
		const response = await fetch(MCP_URL, {
			method: "POST",
			headers: {
				Accept: "application/json, text/event-stream",
				Authorization: token,
				"Content-Type": "application/json",
				...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
			},
			body: JSON.stringify(body),
		});
		if (!response.ok) {
			if (response.status === 401) throw new Error("Tencent Docs MCP authentication failed");
			throw new Error(`Tencent Docs MCP HTTP ${response.status}`);
		}
		const responseSessionId = response.headers.get("mcp-session-id");
		if (responseSessionId) sessionId = responseSessionId;
		const text = await response.text();
		if (!text.trim()) return {};
		const parsed = response.headers.get("content-type")?.includes("text/event-stream")
			? parseSse(text)
			: (JSON.parse(text) as McpResponse);
		if (!parsed) throw new Error("Tencent Docs MCP returned no JSON-RPC response");
		return parsed;
	}

	const initialized = await request({
		jsonrpc: "2.0",
		id: nextId++,
		method: "initialize",
		params: {
			protocolVersion: "2025-03-26",
			capabilities: {},
			clientInfo: { name: "pi-workflows", version: "0.1.0" },
		},
	});
	if (initialized.error) throw new Error(initialized.error.message ?? "Tencent Docs MCP initialize failed");
	await request({ jsonrpc: "2.0", method: "notifications/initialized" });

	return {
		call: (method, params) => request({ jsonrpc: "2.0", id: nextId++, method, params }),
	};
}

function readOnlyTools(value: unknown): McpTool[] {
	if (!value || typeof value !== "object") return [];
	const tools = (value as JsonObject).tools;
	if (!Array.isArray(tools)) return [];
	return tools.filter((tool): tool is McpTool => {
		if (!tool || typeof tool !== "object") return false;
		const candidate = tool as JsonObject;
		return typeof candidate.name === "string" && !WRITE_WORDS.test(candidate.name);
	});
}

function chooseTool(tools: McpTool[], url: string): McpTool | undefined {
	if (extractFileId(url)) {
		return tools.find((tool) => tool.name === "get_content")
			?? tools.find((tool) => READ_WORDS.test(tool.name) || READ_WORDS.test(tool.description ?? ""));
	}
	return tools.find((tool) => tool.name === "doc.resolve_document_structure")
		?? tools.find((tool) => tool.name === "doc.get_outline")
		?? tools.find((tool) => READ_WORDS.test(tool.name) || READ_WORDS.test(tool.description ?? ""));
}

function buildArguments(tool: McpTool, url: string): JsonObject {
	const properties = tool.inputSchema?.properties ?? {};
	const argument: JsonObject = {};
	const fileId = extractFileId(url);
	const urlProperty = Object.keys(properties).find((key) => URL_KEYS.test(key));
	if (fileId && properties.file_id) {
		argument.file_id = fileId;
	} else if (urlProperty) {
		argument[urlProperty] = url;
	}
	for (const required of tool.inputSchema?.required ?? []) {
		if (!(required in argument)) throw new Error(`Read tool ${tool.name} requires unsupported argument: ${required}`);
	}
	return argument;
}

function extractFileId(url: string): string | undefined {
	const path = new URL(url).pathname;
	const match = path.match(/\/(?:aio\/p|aio|doc|sheet|slide|form|mind|flowchart|smartcanvas|smartsheet)\/([^/?#]+)/i);
	return match?.[1];
}

function stringifyResult(result: unknown): string {
	const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
	return text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS)}\n[TRUNCATED]`;
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "tencent_docs_read",
		label: "Tencent Docs (read-only)",
		description: "读取腾讯文档（PDR/需求文档/交付 Case）全文（只读）。场景：需求评审、Case 编写前取原文。约束：仅接受 https://docs.qq.com 文档链接；返回正文截断上限见 MAX_RESULT_CHARS。禁止：当作文档编辑工具用——变更类工具被服务端阻断，写文档需求人工处理。",
		parameters: Type.Object({
			url: Type.String({ description: "A https://docs.qq.com document URL" }),
		}),
		async execute(_toolCallId, params) {
			try {
				assertTencentDocsUrl(params.url);
				const client = await createClient();
				const listed = await client.call("tools/list");
				if (listed.error) throw new Error(listed.error.message ?? "Tencent Docs MCP tools/list failed");
				const tools = readOnlyTools(listed.result);
				const tool = chooseTool(tools, params.url);
				if (!tool) {
					const names = tools.map((candidate) => candidate.name).join(", ") || "none";
					throw new Error(`No read-only Tencent Docs tool found. Available safe candidates: ${names}`);
				}
				const called = await client.call("tools/call", { name: tool.name, arguments: buildArguments(tool, params.url) });
				if (called.error) throw new Error(called.error.message ?? `Tencent Docs tool ${tool.name} failed`);
				return { content: [{ type: "text", text: stringifyResult(called.result) }], details: { tool: tool.name } };
			} catch (error) {
				return {
					content: [{ type: "text", text: `PDR_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}` }],
					details: { readOnly: true },
					isError: true,
				};
			}
		},
	});

	pi.registerTool({
		name: "tencent_docs_create",
		label: "Tencent Docs (create case xlsx → online sheet)",
		description: "把验收 Case 行数组生成样式化在线表格（生成 xlsx → 导入腾讯文档），返回在线 URL。场景：交付阶段生成验收 Case 表。约束：rows 按列名约定（功能名称/功能点/步骤/验收结果/备注）；title 用工单号前缀命名。禁止：给非交付物内容建表（临时草稿用本地文件即可）。",
		parameters: Type.Object({
			title: Type.String({ description: "表格标题（如 HLKCRM-3809 交付Case）" }),
			project_info: Type.Optional(Type.Record(Type.String(), Type.Unknown()), { description: "项目信息键值（所属项目组/项目经理/所属迭代/功能owner 等）" }),
			rows: Type.Array(Type.Record(Type.String(), Type.Unknown()), { description: "Case 行数组，键=列名（功能名称/功能点/步骤/验收结果/备注），同功能名称连续行自动纵向合并" }),
		}),
		async execute(_toolCallId, params) {
			try {
				const { execFile } = await import("node:child_process");
				const { tmpdir } = await import("node:os");
				// H3：脚本路径由扩展自身位置推导（本文件住在 <WF_ROOT>/_shared/extensions/，脚本在同层 scripts/）——
				// 不再硬编码某台机器的 WF_ROOT 绝对路径；仓库 bootstrap 与运行时副本同构，两边都能推导到位。
				const script = join(fileURLToPath(new URL("../scripts/gen_case_xlsx.py", import.meta.url)));
				if (!existsSync(script)) throw new Error(`gen_case_xlsx.py 不存在：${script}（应在扩展同层 _shared/scripts/ 下）`);
				const outPath = join(tmpdir(), `case-${Date.now()}.xlsx`);
				// ponytail: execFile 无 input 选项（静默失败坑）——payload 落 json 文件走 argv
				const jsonPath = join(tmpdir(), `case-${Date.now()}.json`);
				writeFileSync(jsonPath, JSON.stringify({ title: params.title, project_info: params.project_info ?? {}, rows: params.rows, output: outPath }));
				await new Promise<void>((res, rej) => execFile("/usr/bin/python3", [script, jsonPath], { timeout: 30000 }, (err, _so, se) => err ? rej(new Error(`${err.message} ${String(se).slice(0, 200)}`)) : res()));
				if (!existsSync(outPath)) throw new Error("xlsx 生成失败");
				// 上传转在线表格：pre_import → PUT → async_import → progress
				const client = await createClient();
				const listed = await client.call("tools/list");
				const T = Object.fromEntries(((listed.result as any)?.tools ?? []).map((t: any) => [t.name, t]));
				const call = async (name: string, args: JsonObject) => {
					const r = await client.call("tools/call", { name, arguments: args });
					if (r.error) throw new Error(r.error.message ?? `${name} failed`);
					return JSON.parse((r.result as any)?.content?.[0]?.text ?? "{}");
				};
				const crypto = await import("node:crypto");
				const buf = readFileSync(outPath);
				const md5 = crypto.createHash("md5").update(buf).digest("hex");
				const pre = await call("manage.pre_import", { file_name: `${params.title}.xlsx`, file_size: buf.length, file_md5: md5 });
				await fetch(pre.upload_url, { method: "PUT", body: buf });
				const imp = await call("manage.async_import", { file_key: pre.file_key, file_md5: md5, file_name: `${params.title}.xlsx`, file_size: buf.length, task_id: pre.task_id });
				let prog: any = {};
				for (let i = 0; i < 20; i++) {
					await new Promise((res) => setTimeout(res, 3000));
					prog = await call("manage.import_progress", { task_id: imp.task_id });
					if (prog.file_id || prog.url) break;
				}
				if (!prog.file_url) throw new Error(`导入超时：${JSON.stringify(prog).slice(0, 200)}`);
				return { content: [{ type: "text", text: `✓ 已创建在线表格「${params.title}」（${params.rows.length} 行，保留合并单元格与样式）\n链接：${prog.file_url}` }] };
			} catch (error) {
				return { content: [{ type: "text", text: `CREATE_FAILED: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
			}
		},
	});

}
