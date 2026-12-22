// 云效 DevOps MCP 桥接：stdio 起 npx alibabacloud-devops-mcp-server，只暴露只读工具
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";

const SERVER_CMD = process.env.YUNXIAO_MCP_CMD ?? "npx";
const SERVER_ARGS = SERVER_CMD === "npx" ? ["-y", "alibabacloud-devops-mcp-server"] : [];
const INIT_TIMEOUT_MS = 90_000; // npx 冷启动可能很慢
const CALL_TIMEOUT_MS = 120_000;
// 白名单放行查询类动词；create/update/delete/pass/refuse/execute 等写操作全部拒绝
const READ_WORDS = /^(search|get|list|find|count|describe|compare)/;

type JsonRpcResp = { id?: number | string | null; result?: unknown; error?: { message?: string } };

class StdioMcp {
	private child: ChildProcess | null = null;
	private nextId = 1;
	private pending = new Map<number, (r: JsonRpcResp) => void>();
	private buffer = "";
	private inited: Promise<void> | null = null;

	private ensureChild(): ChildProcess {
		if (this.child && this.child.exitCode === null) return this.child;
		const child = spawn(SERVER_CMD, SERVER_ARGS, {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env }, // YUNXIAO_ACCESS_TOKEN 由 kernel/.env 注入
		});
		child.stdout!.on("data", (chunk: Buffer) => {
			this.buffer += chunk.toString();
			let idx: number;
			while ((idx = this.buffer.indexOf("\n")) >= 0) {
				const line = this.buffer.slice(0, idx).trim();
				this.buffer = this.buffer.slice(idx + 1);
				if (!line.startsWith("{")) continue;
				try {
					const msg = JSON.parse(line) as JsonRpcResp;
					if (typeof msg.id === "number" && this.pending.has(msg.id)) {
						this.pending.get(msg.id)!(msg);
						this.pending.delete(msg.id);
					}
				} catch { /* 非 JSON 行忽略 */ }
			}
		});
		child.on("exit", () => { this.child = null; this.inited = null; });
		// spawn ENOENT（launchd PATH 无 npx）不监听会变 uncaught exception 杀死整个 kernel —— 必须兜住
		child.on("error", (e) => { this.child = null; this.inited = null; console.error("[yunxiao-mcp] spawn 失败:", (e as Error).message); });
		this.child = child;
		return child;
	}

	private rpc(method: string, params: Record<string, unknown> | undefined, timeoutMs: number): Promise<JsonRpcResp> {
		const child = this.ensureChild();
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`云效 MCP ${method} 超时 (${timeoutMs / 1000}s)`));
			}, timeoutMs);
			this.pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
			child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
		});
	}

	async ready(): Promise<void> {
		this.inited ??= (async () => {
			const init = await this.rpc("initialize", {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "team-pi-agent", version: "0.1.0" },
			}, INIT_TIMEOUT_MS);
			if (init.error) throw new Error(init.error.message ?? "initialize 失败");
			this.child!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
		})();
		return this.inited;
	}

	async listTools(): Promise<{ name: string; description?: string }[]> {
		await this.ready();
		const r = await this.rpc("tools/list", {}, CALL_TIMEOUT_MS);
		if (r.error) throw new Error(r.error.message ?? "tools/list 失败");
		const tools = (r.result as { tools?: { name: string; description?: string }[] })?.tools ?? [];
		return tools.filter((t) => READ_WORDS.test(t.name));
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<string> {
		if (!READ_WORDS.test(name)) throw new Error(`拒绝调用写操作工具: ${name}（只允许 search/get/list/find/count/describe/compare）`);
		await this.ready();
		const r = await this.rpc("tools/call", { name, arguments: args }, CALL_TIMEOUT_MS);
		if (r.error) throw new Error(r.error.message ?? `${name} 失败`);
		const result = r.result as { content?: { type: string; text?: string }[]; isError?: boolean };
		const text = (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
		return text || JSON.stringify(r.result);
	}

	stop() { this.child?.kill(); }
}

export default function yunxiaoMcp(pi: ExtensionAPI) {
	// 兼容两种注入名：官方 YUNXIAO_ACCESS_TOKEN 或团队 .env 的 YUNXIAO_TOKEN
	// D-2 凭据保险箱：kernel 经 globalThis 桥注入团队设置值（secrets 优先，.env 兜底）
	type SecretBridge = { getYunxiaoToken: () => string | null };
	const bridge = (globalThis as Record<symbol, Record<string, unknown>>)[Symbol.for("__team_pi_secret_bridge__")] as SecretBridge | null;
	if (bridge?.getYunxiaoToken && !process.env.YUNXIAO_ACCESS_TOKEN) {
		const t = bridge.getYunxiaoToken();
		if (t) process.env.YUNXIAO_ACCESS_TOKEN = t;
	}
	if (!process.env.YUNXIAO_ACCESS_TOKEN && process.env.YUNXIAO_TOKEN) {
		process.env.YUNXIAO_ACCESS_TOKEN = process.env.YUNXIAO_TOKEN;
	}
	if (!process.env.YUNXIAO_ACCESS_TOKEN) return; // 未配 token 时静默跳过，不阻塞会话创建
	const mcp = new StdioMcp();

	pi.registerTool({
		name: "yunxiao_list_tools",
		label: "云效工具列表",
		description: "列出可用的云效（阿里云 DevOps）只读工具名称与说明。先调本工具发现能力，再用 yunxiao_call 调用。",
		parameters: Type.Object({}),
		execute: async () => {
			const tools = await mcp.listTools();
			return { content: [{ type: "text", text: tools.map((t) => `${t.name}: ${t.description ?? ""}`).join("\n") }] };
		},
	});

	pi.registerTool({
		name: "yunxiao_call",
		label: "云效查询",
		description: "调用一个云效只读工具（仅 search/get/list/find/count/describe/compare 开头）。orgId 用 68b533edefefeec54ed622b6；查工单时如果知道 openWorkitemIdentifier 则用 get_work_item。",
		parameters: Type.Object({
			tool: Type.String({ description: "云效 MCP 工具名" }),
			args: Type.Record(Type.String(), Type.Unknown(), { description: "工具参数对象" }),
		}),
		execute: async (_id, params) => {
			const text = await mcp.callTool(params.tool, params.args);
			return { content: [{ type: "text", text: text.slice(0, 80_000) }] };
		},
	});
}
