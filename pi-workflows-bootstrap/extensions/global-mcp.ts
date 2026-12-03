// global-mcp.ts — 全局 MCP 接入：把 ~/.pi/agent/mcp.json 的 stdio server 接进内核会话。
// 为什么要它：内核建会话用 noExtensions:true（只加载项目 workspace.json mcp[] 的扩展），
// pi 自带的 mcp 加载器（pi-mcp-adapter）在内核会话里不生效——/pi CLI 能用的全局 MCP，内核角色用不上。
//
// 与 generic-mcp.ts 的区别（旧桥的两个老毛病都在这修掉）：
//   1) 工具清单在建会话前预取好（内核 await prefetchGlobalMcpTools 后再加载扩展）：
//      registerTool 全部发生在工厂执行期间，不存在「加载完才异步注册 → ctx 判 stale / 工具表里没有」；
//   2) 参数 schema 直接用 server 的 inputSchema：官方升级新增参数不用改桥。
//
// 直出白名单：只有 server 配置的 directTools 名单里的工具进模型工具表（用原始工具名，
// 与 /pi CLI 的 pi-mcp-adapter 命名一致，角色 roles.json 两侧通用）。名单外的工具
// （nacos 发布 / MQ / consul 写 / salesforce 等写类）不暴露给模型。
//
// 配置来源：内核把全局 mcp.json 的 stdio 节收成 GLOBAL_MCP_CONFIG 注入环境（沿 API_TEST_CONFIG 模式）：
//   [{ name, command, args, directTools }]
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";

interface GlobalServer { name: string; command: string; args?: string[]; directTools?: true | string[] }
interface ToolDef { name: string; description?: string; inputSchema?: Record<string, unknown> }
type JsonRpcResp = { id?: number | string | null; result?: any; error?: { message?: string } };

// 配置必须在「调用时」读，不能在模块加载时读（踩坑记录）：内核是静态 import 本模块的，模块加载发生在
// 它设置 GLOBAL_MCP_CONFIG 之前——加载时读到的永远是空数组，预取一进去就 return，0 工具且不报错。
function readServers(): GlobalServer[] {
	try { return JSON.parse(process.env.GLOBAL_MCP_CONFIG ?? "[]") as GlobalServer[]; } catch { return []; }
}

const INIT_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 120_000;
const TOOL_TEXT_LIMIT = 60_000;

// 与 elastic-prod-mcp.ts / generic-mcp.ts 同构的 stdio JSON-RPC 客户端
class StdioMcp {
	private child: ChildProcess | null = null;
	private nextId = 1;
	private pending = new Map<number, (r: JsonRpcResp) => void>();
	private buffer = "";
	private inited: Promise<void> | null = null;

	constructor(private label: string, private command: string, private args: string[]) {}

	private ensureChild(): ChildProcess {
		if (this.child && this.child.exitCode === null) return this.child;
		const child = spawn(this.command, this.args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
		// 必带守卫：launchd 无 PATH 时 ENOENT 变 uncaught 会杀死整个 kernel
		child.on("error", (e) => { this.child = null; this.inited = null; console.error(`[global-mcp:${this.label}] spawn 失败:`, (e as Error).message); });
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
					// 子进程秒退（冷启动失败/被杀）→ 清掉退出回调置空的 child，重试一次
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
			this.child!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", "method": "notifications/initialized" }) + "\n");
		})();
		return this.inited;
	}

	async listTools(): Promise<ToolDef[]> {
		await this.ready();
		const r = await this.rpc("tools/list", {}, INIT_TIMEOUT_MS);
		if (r.error) throw new Error(r.error.message ?? "tools/list 失败");
		return ((r.result?.tools ?? []) as ToolDef[]);
	}

	/** tools/call：dbx-mcp 把业务错误放在 content 里并置 isError（不走 JSON-RPC error），调用方据此决定是否标红 */
	async callToolRaw(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
		await this.ready();
		const r = await this.rpc("tools/call", { name, arguments: args }, CALL_TIMEOUT_MS);
		if (r.error) throw new Error(r.error.message ?? `${name} 失败`);
		const content = r.result?.content;
		return {
			text: Array.isArray(content) ? content.map((c: any) => c.text ?? "").join("\n") : JSON.stringify(r.result),
			isError: r.result?.isError === true,
		};
	}
}

// 模块级单例：内核进程内一个 server 一个子进程，角色会话共用
const clients = new Map<string, StdioMcp>();
const clientOf = (s: { name: string; command: string; args?: string[] }) => {
	let c = clients.get(s.name);
	if (!c) { c = new StdioMcp(s.name, s.command, s.args ?? []); clients.set(s.name, c); }
	return c;
};

// 工具清单的传递方式（踩坑记录）：内核用 Bun 原生 import 加载本模块做预取，而 pi 的扩展加载器用 jiti.import
// 再加载一次——两套模块系统 = 两个模块实例，模块级 Map 不共享（实测 prefetch 函数都不是同一个）。
// 初版把清单存在模块级 Map 里，结果 jiti 那份实例永远读到空表、一个工具都不注册，且不报任何错。
// 现改为经进程级通道传递：内核 await 预取后写 GLOBAL_MCP_TOOLS，工厂执行时同步读取——不依赖模块身份，
// 也不存在「加载完才异步注册 → ctx 判 stale」的老问题。
// 预取失败（server 未起/未授权）→ 该 server 清单为空 → 不注册其工具；角色声明了 dbx_* 会得到「本工作区未提供」
// 提示，而不是注册出一批必然报错的壳。下次建会话重试。
export const GLOBAL_MCP_TOOLS_ENV = "GLOBAL_MCP_TOOLS";

/** 读回预取结果：{ [server]: ToolDef[] }；未预取/解析失败 = 空对象 */
function readPrefetched(): Record<string, ToolDef[]> {
	try {
		const v = JSON.parse(process.env[GLOBAL_MCP_TOOLS_ENV] ?? "{}");
		return v && typeof v === "object" ? v as Record<string, ToolDef[]> : {};
	} catch { return {}; }
}

/** 内核调用：逐 server 取 tools/list 并写回进程级通道。失败的 server 记为空清单（不抛，不阻塞建会话）。 */
export async function prefetchGlobalMcpTools(): Promise<void> {
	const servers = readServers();
	if (!servers.length) return;
	const results = await Promise.allSettled(servers.map(async (s) => ({ name: s.name, tools: await clientOf(s).listTools() })));
	const out: Record<string, ToolDef[]> = {};
	for (let i = 0; i < servers.length; i++) {
		const s = servers[i];
		const res = results[i];
		if (res.status === "fulfilled") {
			out[res.value.name] = res.value.tools;
			const direct = s.directTools;
			const n = direct === true ? res.value.tools.length : (direct ?? []).filter((x) => res.value.tools.some((tt) => tt.name === x)).length;
			console.log(`[global-mcp:${s.name}] 已接入 ${res.value.tools.length} 个工具，直出 ${n} 个`);
		} else {
			out[s.name] = []; // 失败：空清单，下次建会话重试
			console.error(`[global-mcp:${s.name}] 预取工具清单失败（本轮不注册其工具）: ${(res.reason as Error)?.message ?? res.reason}`);
		}
	}
	process.env[GLOBAL_MCP_TOOLS_ENV] = JSON.stringify(out);
}

const registerDirectTool = (pi: ExtensionAPI, s: GlobalServer, t: ToolDef) => {
	const allowed = s.directTools === true || (Array.isArray(s.directTools) && s.directTools.includes(t.name));
	if (!allowed) return;
	pi.registerTool({
		name: t.name,
		label: t.name,
		description: t.description ?? `${s.name} 的工具`,
		parameters: (t.inputSchema as any) ?? Type.Object({}),
		execute: async (_id, params) => {
			try {
				const r = await clientOf(s).callToolRaw(t.name, (params ?? {}) as Record<string, unknown>);
				if (r.isError) return { content: [{ type: "text" as const, text: `${t.name.toUpperCase()}_ERROR: ${r.text}` }], details: {}, isError: true as const };
				return { content: [{ type: "text" as const, text: r.text.slice(0, TOOL_TEXT_LIMIT) }], details: {} };
			} catch (e: any) {
				return { content: [{ type: "text" as const, text: `${t.name.toUpperCase()}_ERROR: ${e.message}` }], details: {}, isError: true as const };
			}
		},
	});
};

export default function globalMcp(pi: ExtensionAPI) {
	const servers = readServers();
	const lists = readPrefetched();
	for (const s of servers) {
		for (const tool of lists[s.name] ?? []) registerDirectTool(pi, s, tool);
	}
}
