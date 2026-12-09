// 智谱视觉理解桥：stdio 起 npx @z_ai/mcp-server，8 个视觉工具透传
// image_source 支持本地路径或 URL（@z_ai/mcp-server 原生语义）
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";

const CMD = process.env.ZAI_VISION_CMD ?? "npx";
const ARGS = ["-y", "@z_ai/mcp-server@latest"];
const INIT_TIMEOUT_MS = 90_000; // npx 冷启动
const CALL_TIMEOUT_MS = 180_000; // 视觉推理慢

type JsonRpcResp = { id?: number; result?: { tools?: unknown[]; content?: { type: string; text?: string }[] }; error?: { message?: string } };

class StdioMcp {
	private child: ChildProcess | null = null;
	private nextId = 1;
	private pending = new Map<number, (r: JsonRpcResp) => void>();
	private buffer = "";
	private inited: Promise<void> | null = null;

	private ensureChild(): ChildProcess {
		if (this.child && this.child.exitCode === null) return this.child;
		const child = spawn(CMD, ARGS, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
		child.on("error", (e) => { this.child = null; this.inited = null; console.error("[zai-vision] spawn 失败:", (e as Error).message); });
		child.stdout!.on("data", (chunk: Buffer) => {
			this.buffer += chunk.toString();
			let idx: number;
			while ((idx = this.buffer.indexOf("\n")) >= 0) {
				const line = this.buffer.slice(0, idx).trim();
				this.buffer = this.buffer.slice(idx + 1);
				if (!line.startsWith("{")) continue;
				try {
					const msg = JSON.parse(line) as JsonRpcResp;
					if (typeof msg.id === "number" && this.pending.has(msg.id)) { this.pending.get(msg.id)!(msg); this.pending.delete(msg.id); }
				} catch { /* 非 JSON 行忽略 */ }
			}
		});
		child.on("exit", () => { this.child = null; this.inited = null; });
		this.child = child;
		return child;
	}

	private rpc(method: string, params: Record<string, unknown> | undefined, timeoutMs: number): Promise<JsonRpcResp> {
		const child = this.ensureChild();
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`zai-vision ${method} 超时 (${timeoutMs / 1000}s)`)); }, timeoutMs);
			this.pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
			child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
		});
	}

	async ready(): Promise<void> {
		this.inited ??= (async () => {
			const init = await this.rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "team-pi-agent", version: "0.1.0" } }, INIT_TIMEOUT_MS);
			if (init.error) throw new Error(init.error.message ?? "initialize 失败");
			this.child!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
		})();
		return this.inited;
	}

	async listTools() {
		await this.ready();
		const r = await this.rpc("tools/list", {}, CALL_TIMEOUT_MS);
		return r.result?.tools ?? [];
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<string> {
		await this.ready();
		const r = await this.rpc("tools/call", { name, arguments: args }, CALL_TIMEOUT_MS);
		if (r.error) throw new Error(r.error.message ?? `${name} 失败`);
		return (r.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n") || JSON.stringify(r.result);
	}
}

export default function zaiVision(pi: ExtensionAPI) {
	if (!process.env.Z_AI_API_KEY) return; // 无 key 静默跳过
	const mcp = new StdioMcp();
	const text = (t: string) => ({ content: [{ type: "text", text: t.slice(0, 100_000) }] });

	pi.registerTool({
		name: "zai_vision_list",
		label: "视觉工具列表",
		description: "列出可用的视觉理解工具（8 个：截图诊断/UI对图/技术图理解/图表分析等）。",
		parameters: Type.Object({}),
		execute: async () => text((await mcp.listTools() as { name: string; description?: string }[]).map((t) => `${t.name}: ${t.description ?? ""}`).join("\n")),
	});

	pi.registerTool({
		name: "zai_vision_call",
		label: "视觉理解",
		description: "调用一个视觉理解工具（先 zai_vision_list 看清单）。场景：截图诊断/UI 对图/图表分析。约束：image_source 传本地图片路径或 URL；tool 名先经 zai_vision_list 确认。禁止：盲传 tool 名；拿它读非图片内容。",
		parameters: Type.Object({
			tool: Type.String({ description: "工具名，如 analyze_image / diagnose_error_screenshot / ui_diff_check" }),
			args: Type.Record(Type.String(), Type.Unknown(), { description: "工具参数，见各工具 schema" }),
		}),
		execute: async (_i, p) => text(await mcp.callTool(p.tool, p.args)),
	});
}
