// generic-mcp.ts — 配置驱动通用 stdio MCP 桥：新服务接 pi 不再写桥文件。
// kernel 把 workspace.json mcp[] 里 enabled 且带 generic 节的连接器收成
// GENERIC_MCP_CONFIG（沿 API_TEST_CONFIG 注入模式），本扩展按 server 名注册
// <name>_list / <name>_call 工具对。配置见项目 workspace.json，凭据在 .env。
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";

interface GenericServer { name: string; command: string; args?: string[]; }
const servers: GenericServer[] = (() => {
	try { return JSON.parse(process.env.GENERIC_MCP_CONFIG ?? "[]") as GenericServer[]; } catch { return []; }
})();

const INIT_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 120_000; // ponytail: nacos publish 带真实集群回读，冷启动+公网映射留足余量

type JsonRpcResp = { id?: number | string | null; result?: unknown; error?: { message?: string } };

class StdioMcp {
	private child: ChildProcess | null = null;
	private nextId = 1;
	private pending = new Map<number, (r: JsonRpcResp) => void>();
	private buffer = "";
	private inited: Promise<void> | null = null;

	constructor(private cmd: string, private args: string[], private label: string) {}

	private ensureChild(): ChildProcess {
		if (this.child && this.child.exitCode === null) return this.child;
		const child = spawn(this.cmd, this.args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
		// 必带守卫：launchd 无 PATH 时 ENOENT 变 uncaught 会杀死整个 kernel（血泪坑）
		child.on("error", (e) => { this.child = null; this.inited = null; console.error(`[generic-mcp:${this.label}] spawn 失败:`, (e as Error).message); });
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
				const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.label} ${method} 超时 (${timeoutMs / 1000}s)`)); }, timeoutMs);
				this.pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
				try {
					child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
				} catch (e: any) {
					this.pending.delete(id); clearTimeout(timer);
					// ponytail: 子进程秒退（冷启动失败/被杀）→ 清掉退出回调置空的 child，prune 重试一次
					if (retry) { this.child = null; this.inited = null; resolve(attempt(false)); }
					else reject(new Error(`${this.label} ${method} 写入失败: ${e.message}`));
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
		const r = await this.rpc("tools/list", {}, CALL_TIMEOUT_MS);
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

const pool = new Map<string, StdioMcp>();
const mcpOf = (s: GenericServer) => {
	if (!pool.has(s.name)) pool.set(s.name, new StdioMcp(s.command, s.args ?? [], s.name));
	return pool.get(s.name)!;
};

export default function genericMcp(pi: ExtensionAPI) {
	if (!servers.length) return; // 未配置静默跳过（同 api-test 模式）
	const text = (t: string) => ({ content: [{ type: "text" as const, text: t.slice(0, 100_000) }], details: {} });

	for (const s of servers) {
		pi.registerTool({
			name: `${s.name}_list`,
			label: `${s.name} 工具清单`,
			description: `列出通用 MCP「${s.name}」提供的全部工具。用前先看清单。`,
			parameters: Type.Object({}),
			execute: async () => {
				try {
					const tools = await mcpOf(s).listTools();
					return text(tools.map((t) => `${t.name}: ${t.description ?? ""}`).join("\n") || "(无工具)");
				} catch (e: any) {
					return { content: [{ type: "text" as const, text: `${s.name.toUpperCase()}_ERROR: ${e.message}` }], details: {}, isError: true as const };
				}
			},
		});
		pi.registerTool({
			name: `${s.name}_call`,
			label: `${s.name} 调用`,
			description: `调用通用 MCP「${s.name}」的工具（透传，工具名先经 ${s.name}_list 查看）。写类工具（如 publish_config）自带服务端备份，仍请先确认目标 namespace/dataId。`,
			parameters: Type.Object({
				tool: Type.String({ description: "工具名（先 " + s.name + "_list 查看）" }),
				args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "工具参数（JSON 对象）" })),
			}),
			execute: async (_id, params) => {
				try {
					return text(await mcpOf(s).callTool(String((params as any).tool ?? ""), ((params as any).args ?? {}) as Record<string, unknown>));
				} catch (e: any) {
					return { content: [{ type: "text" as const, text: `${s.name.toUpperCase()}_ERROR: ${e.message}` }], details: {}, isError: true as const };
				}
			},
		});
	}
}
