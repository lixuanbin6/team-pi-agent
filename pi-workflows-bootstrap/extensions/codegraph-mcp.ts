// codegraph 桥接：stdio 起 codegraph serve --mcp，暴露只读查询工具
// 前置：项目 repo 已 codegraph init && index（.codegraph/ 在 repo 根）
// 1.6.x：MCP 只剩一个 codegraph_explore（search/callers/impact/context 全并入）
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";

const CMD = process.env.CODEGRAPH_BIN ?? "codegraph"; // PATH 由 launchd plist 注入
const INIT_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 120_000;

type JsonRpcResp = { id?: number | string | null; result?: unknown; error?: { message?: string } };

class StdioMcp {

	private child: ChildProcess | null = null;
	private nextId = 1;
	private pending = new Map<number, (r: JsonRpcResp) => void>();
	private buffer = "";
	private inited: Promise<void> | null = null;
	serveCwd = process.env.CODEGRAPH_SERVE_CWD ?? process.env.HOME; // ponytail: projectPath 参数优先，此为 fallback

	private ensureChild(): ChildProcess {
		if (this.child && this.child.exitCode === null) return this.child;
		// ponytail: 不传 -p——codegraph 自动向上找 .codegraph；pi 会话 cwd 在 repo/worktree 内即可命中
		// codegraph serve 靠 cwd 向上找 .codegraph——必须设在 worktree/repo 内而非 kernel 进程 cwd
		const child = spawn(CMD, ["serve", "--mcp"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env }, cwd: this.serveCwd });
		child.on("error", (e) => { this.child = null; this.inited = null; console.error("[codegraph] spawn 失败:", (e as Error).message); });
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
			const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`codegraph ${method} 超时`)); }, timeoutMs);
			this.pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
			child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
		});
	}

	async ready(cwd?: string) { if (cwd) this.serveCwd = cwd;

		this.inited ??= (async () => {
			const init = await this.rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "team-pi-agent", version: "0.1.0" } }, INIT_TIMEOUT_MS);
			if (init.error) throw new Error(init.error.message ?? "initialize 失败");
			this.child!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
		})();
		return this.inited;
	}

	async call(name: string, args: Record<string, unknown>, cwd: string): Promise<string> {
		await this.ready(cwd);
		// kernel $repo 可能是 worktree 的上级（worktree=repo 本身时）——projectPath 下探一层找 .codegraph
		let projectPath = cwd;
		if (!existsSync(`${cwd}/.codegraph`) && existsSync(`${cwd}/repo/.codegraph`)) projectPath = `${cwd}/repo`;
		const r = await this.rpc("tools/call", { name, arguments: { projectPath, ...args } }, CALL_TIMEOUT_MS);
		if (r.error) throw new Error(r.error.message ?? `${name} 失败`);
		const result = r.result as { content?: { type: string; text?: string }[] };
		return (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n") || JSON.stringify(r.result);
	}
}

export default function codegraphExt(pi: ExtensionAPI) {
	// ponytail: kernel 进程 cwd 不是 repo（launchd 起在 team-pi-agent），不能拿 cwd 判断索引存在。
	// 直接放行——serve 起来后 explore 会如实报告索引状态；没有 .codegraph 的项目调用时自然报错。
	const mcp = new StdioMcp();
	const text = (t: string) => ({ content: [{ type: "text", text: t.slice(0, 80_000) }] });

	pi.registerTool({
		name: "codegraph_explore",
		label: "代码图谱探索",
		description: "PRIMARY TOOL — 代码图谱只读查询（符号源码+调用关系+影响面一次返回）。场景：分析/开发/改代码前先调它，查'谁调它/改它影响啥'也走这里，等价 Read 无需再开文件。约束：query 用符号名/文件名/短词组或自然语言；maxFiles 缺省 12。禁止：拿它做全文搜索或替代 bash grep 查非代码内容。",
		parameters: Type.Object({
			query: Type.String({ description: "符号名/文件名/短代码词组，或自然语言问题。如 'CommissionStep'、'账单计提流程 BillUserManual'、'mutateElement renderScene'" }),
			maxFiles: Type.Optional(Type.Number({ description: "最多返回源码的文件数，默认 12" })),
		}),
		execute: async (_i, p, _s, _u, ctx) => {
			const args: Record<string, unknown> = { query: p.query };
			if (p.maxFiles) args.maxFiles = p.maxFiles;
			return text(await mcp.call("codegraph_explore", args, ctx.cwd));
		},
	});
}
