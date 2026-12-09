// browser-mcp.ts — Playwright MCP 桥：有头浏览器（可点击菜单/登录/滚动后抓渲染后内容）。
// 与 prd-fetch（纯 fetch 静态抓取）互补：JS 渲染页/需交互的页面用这个。
// 配置：workspace.json mcp 节 { name:"browser", path:"_shared/extensions/browser-mcp.ts", enabled:true }
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";

const INIT_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 120_000;

type JsonRpcResp = { id?: number | string | null; result?: unknown; error?: { message?: string } };

class StdioMcp {
	private child: ChildProcess | null = null;
	private nextId = 1;
	private pending = new Map<number, (r: JsonRpcResp) => void>();
	private buffer = "";
	private inited: Promise<void> | null = null;

	private ensureChild(): ChildProcess {
		if (this.child && this.child.exitCode === null) return this.child;
		// 有头模式（界面可见，复用本机 Chrome 用户态不易被反爬）；无显示环境时加 --headless
		// @playwright/mcp 钉版（勿回 @latest）：@latest 每次建会话都可能拉新版，新版要求新浏览器 revision，会反复出现「浏览器突然不可用 → 重下 150MB」（2026-11-24 案例：0.0.86 起 chromium 默认走 chrome-for-testing 构建）
		const child = spawn("npx", ["-y", "@playwright/mcp@0.0.86", "--browser", "chromium"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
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
					if (retry) { this.child = null; this.inited = null; resolve(this.rpc(method, params, timeoutMs)); }
					else reject(new Error(`MCP ${method} 写入失败: ${e.message}`));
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

	async callTool(name: string, args: Record<string, unknown>): Promise<string> {
		await this.ready();
		const r = await this.rpc("tools/call", { name, arguments: args }, CALL_TIMEOUT_MS);
		if (r.error) throw new Error(r.error.message ?? `${name} 失败`);
		const content = (r.result as any)?.content;
		return Array.isArray(content) ? content.map((c: any) => c.text ?? "").join("\n") : JSON.stringify(r.result);
	}
}

const mcp = new StdioMcp();

export default function browserMcp(pi: ExtensionAPI) {
	pi.registerTool({
		name: "browser_open",
		label: "浏览器打开页面",
		description: "用真实浏览器打开 URL（执行 JS 渲染），返回页面可交互快照。场景：菜单点击后才加载的 SPA 页面、需要登录态的页面。约束：一次会话开的页面要收敛在目标任务域名内。禁止：批量爬取页面、拿它替代 prd_fetch 读静态文档（纯抓取更快）。",
		parameters: Type.Object({ url: Type.String({ description: "页面 URL" }) }),
		execute: async (_id: string, params: Record<string, unknown>) => {
			// 0.0.86 起 browser_open 改名 browser_navigate，且快照不再内联（落盘 .playwright-mcp/*.yml 链接）；
			// 旧版仍是 browser_open + 内联快照。对外工具名保持 browser_open（角色边界/UI 都认它），内部双版本兼容。
			const url = String(params.url ?? "");
			try {
				let text: string;
				let legacy = false;
				try {
					text = await mcp.callTool("browser_navigate", { url });
				} catch (e: any) {
					if (!/not found/i.test(String(e.message ?? ""))) throw e;
					legacy = true;
					text = await mcp.callTool("browser_open", { url });
				}
				if (!legacy) {
					try { text += "\n\n### Page Snapshot\n" + await mcp.callTool("browser_snapshot", {}); } catch { /* 快照失败不阻塞导航结果 */ }
				}
				return { content: [{ type: "text" as const, text: text.slice(0, 60_000) }], details: {} };
			} catch (e: any) {
				return { content: [{ type: "text" as const, text: `BROWSER_ERROR: ${e.message}` }], details: {}, isError: true as const };
			}
		},
	});

	pi.registerTool({
		name: "browser_click",
		label: "浏览器点击元素",
		description: "点击页面元素（菜单/按钮/标签页），返回点击后页面状态。element 来自 browser_open 快照的 ref。",
		parameters: Type.Object({
			element: Type.String({ description: "元素语义描述" }),
			ref: Type.String({ description: "快照中的元素 ref" }),
		}),
		execute: call("browser_click"),
	});

	pi.registerTool({
		name: "browser_snapshot",
		label: "浏览器页面快照",
		description: "获取当前页面渲染后的可交互快照（含元素 ref），用于确认点击/加载后的内容。",
		parameters: Type.Object({}),
		execute: call("browser_snapshot"),
	});
}

function call(name: string) {
	return async (_id: string, params: Record<string, unknown>) => {
		try {
			const text = await mcp.callTool(name, params);
			return { content: [{ type: "text" as const, text: text.slice(0, 60_000) }], details: {} };
		} catch (e: any) {
			return { content: [{ type: "text" as const, text: `BROWSER_ERROR: ${e.message}` }], details: {}, isError: true as const };
		}
	};
}
