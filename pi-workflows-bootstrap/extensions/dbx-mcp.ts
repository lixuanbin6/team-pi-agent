// dbx-mcp.ts — DBX 数据库客户端 MCP 桥（stdio npx @dbx-app/mcp-server）。
// 前置：DBX 桌面应用在跑（Web 端口 4224，桥通过它查询数据库）。
// 配置全在 workspace.json mcp 节：{ name:"dbx", path:"_shared/extensions/dbx-mcp.ts", enabled:true }
// 凭据 env：DBX_WEB_PASSWORD（.env 里配 DBX Web 登录密码）
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";

const INIT_TIMEOUT_MS = 90_000; // npx 冷启动
const CALL_TIMEOUT_MS = 60_000;
// 只读白名单：查询/列表/结构。写操作（execute 写语句等）按需再放——数据库写操作走人工评审
const READ_ONLY = /^(list_|describe_|show_|get_|search_|select)/i;

type JsonRpcResp = { id?: number | string | null; result?: unknown; error?: { message?: string } };

class StdioMcp {
	private child: ChildProcess | null = null;
	private nextId = 1;
	private pending = new Map<number, (r: JsonRpcResp) => void>();
	private buffer = "";
	private inited: Promise<void> | null = null;

	private ensureChild(): ChildProcess {
		if (this.child && this.child.exitCode === null) return this.child;
		const child = spawn("npx", ["-y", "@dbx-app/mcp-server"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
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
		this.child = child;
		return child;
	}

	private rpc(method: string, params: Record<string, unknown> | undefined, timeoutMs: number): Promise<JsonRpcResp> {
		const attempt = (retry: boolean): Promise<JsonRpcResp> => {
			const child = this.ensureChild();
			const id = this.nextId++;
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`MCP ${method} 超时 (${timeoutMs / 1000}s)`)); }, timeoutMs);
				this.pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
				try {
					child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
				} catch (e: any) {
					this.pending.delete(id); clearTimeout(timer);
					// ponytail: 子进程秒退 → 重建后内联重试一次（不用 this.attempt，避免方法引用）
					if (retry) {
						const child2 = this.ensureChild();
						const id2 = this.nextId++;
						const timer2 = setTimeout(() => { this.pending.delete(id2); reject(new Error(`MCP ${method} 重试超时`)); }, timeoutMs);
						this.pending.set(id2, (r) => { clearTimeout(timer2); resolve(r); });
						try {
							child2.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: id2, method, ...(params ? { params } : {}) }) + "\n");
						} catch (e2: any) {
							this.pending.delete(id2); clearTimeout(timer2);
							reject(new Error(`MCP ${method} 重试写入失败: ${e2.message}`));
						}
					} else reject(new Error(`MCP ${method} 写入失败: ${e.message}`));
				}
			});
		};
		return attempt(true);
	}

	async ready(): Promise<void> {
		this.inited ??= (async () => {
			const init = await this.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "team-pi-agent", version: "0.1.0" } }, INIT_TIMEOUT_MS);
			if (init.error) throw new Error(init.error.message ?? "initialize 失败");
			this.child!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
		})();
		return this.inited;
	}

	async listTools(): Promise<{ name: string; description?: string }[]> {
		await this.ready();
		const r = await this.rpc("tools/list", undefined, CALL_TIMEOUT_MS);
		if (r.error) throw new Error(r.error.message ?? "tools/list 失败");
		return ((r.result as any)?.tools ?? []) as { name: string; description?: string }[];
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<string> {
		await this.ready();
		const r = await this.rpc("tools/call", { name, arguments: args }, CALL_TIMEOUT_MS);
		if (r.error) throw new Error(r.error.message ?? `${name} 失败`);
		const content = (r.result as any)?.content;
		return Array.isArray(content) ? content.map((c: any) => c.text ?? "").join("\n") : JSON.stringify(r.result);
	}
}

const mcp = new StdioMcp();

export default function dbxMcp(pi: ExtensionAPI) {
	const call = (name: string) => async (_id: string, params: Record<string, unknown>) => {
		try {
			const text = await mcp.callTool(name, params);
			return { content: [{ type: "text" as const, text: text.slice(0, 60_000) }], details: {} };
		} catch (e: any) {
			return { content: [{ type: "text" as const, text: `DBX_ERROR: ${e.message}` }], details: {}, isError: true as const };
		}
	};

	pi.registerTool({
		name: "dbx_tools",
		label: "DBX 工具清单",
		description: "列出 DBX MCP 提供的全部数据库工具（连接/查询/结构），首次调用会冷启动 npx。",
		parameters: Type.Object({}),
		execute: async () => {
			const tools = await mcp.listTools();
			return { content: [{ type: "text" as const, text: tools.map((t) => `${t.name} — ${t.description ?? ""}`).join("\n").slice(0, 20_000) }], details: {} };
		},
	});

	pi.registerTool({
		name: "dbx_call",
		label: "DBX 调用",
		description: "调用 DBX 数据库工具（透传）。只读操作（list_/describe_/show_/select_ 前缀）直接放行；其余需用户明确要求。",
		parameters: Type.Object({
			tool: Type.String({ description: "DBX 工具名（先 dbx_tools 查看）" }),
			args: Type.Record(Type.String(), Type.Unknown(), { description: "工具参数" }),
		}),
		execute: async (_id, params) => {
			if (!READ_ONLY.test(params.tool) && !String(params.tool).match(/query|select/i)) {
				return { content: [{ type: "text" as const, text: `拒绝调用 ${params.tool}：非只读工具需用户明确指令（工具名需含 query/select 或 list_/describe_ 前缀）` }], details: {}, isError: true };
			}
			return call(params.tool)("_id", params.args);
		},
	});
}
