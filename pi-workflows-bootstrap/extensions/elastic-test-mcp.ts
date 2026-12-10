// 测试环境日志 MCP 桥：stdio 起 elastic_mcp/server_test.py，暴露只读查询工具。
// 工具面与生产 prod-log-triage 一致：search / search_trace / aggregate / list_indices。
// server 自动登录 elastic 并处理 sid 过期重登，桥不感知。
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";

// H2：本机路径不进仓库（2026-12-09 G1 去默认值）——CMD/SCRIPT 必须经 ~/.pi/workspaces/.env 注入
// （ELASTIC_TEST_MCP_CMD / ELASTIC_TEST_MCP_SCRIPT）；缺失时扩展不注册工具并报错，不再回落到某台机器的硬编码路径。
const SERVER_CMD = process.env.ELASTIC_TEST_MCP_CMD ?? "";
const SERVER_SCRIPT = process.env.ELASTIC_TEST_MCP_SCRIPT ?? "";
const INIT_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 60_000;

type JsonRpcResp = { id?: number | string | null; result?: unknown; error?: { message?: string } };

class StdioMcp {
	private child: ChildProcess | null = null;
	private nextId = 1;
	private pending = new Map<number, (r: JsonRpcResp) => void>();
	private buffer = "";
	private inited: Promise<void> | null = null;

	private ensureChild(): ChildProcess {
		if (this.child && this.child.exitCode === null) return this.child;
		const child = spawn(SERVER_CMD, [SERVER_SCRIPT], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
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
					// ponytail: 子进程秒退（冷启动失败/被杀）→ 清掉退出回调置空的 child，prune 重试一次
					if (retry) { this.child = null; this.inited = null; resolve(attempt(false)); }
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

export default function elasticTestMcp(pi: ExtensionAPI) {
	console.log(`[elastic-test-mcp] 加载：ELASTIC_TEST_MCP_CMD=${SERVER_CMD ? "已配置" : "空"}，注册 4 个 testlog_* 工具`);
	if (!SERVER_CMD || !SERVER_SCRIPT) {
		console.error("[elastic-test-mcp] 缺少 ELASTIC_TEST_MCP_CMD / ELASTIC_TEST_MCP_SCRIPT 环境变量，本扩展不注册工具（在 ~/.pi/workspaces/.env 配置后重启内核）");
		return;
	}
	// 白名单：只读查询四件套
	const call = (name: string) => async (_id: string, params: Record<string, unknown>) => {
		try {
			const text = await mcp.callTool(name, params);
			return { content: [{ type: "text" as const, text: text.slice(0, 60_000) }], details: {} };
		} catch (e: any) {
			return { content: [{ type: "text" as const, text: `ELASTIC_TEST_ERROR: ${e.message}` }], details: {}, isError: true as const };
		}
	};

	pi.registerTool({
		name: "testlog_search",
		label: "测试环境日志搜索",
		description: "测试环境 ES 原始日志查询（只读，经 Kibana bsearch）。场景：联调/测试报错排查。约束：query_body 尽量带时间范围；多服务用 message.service 过滤；index 用 .ds-logs-spring-apps-*（业务日志唯一数据流）；query_body 是 ES DSL JSON 字符串。禁止：无范围全量深翻、超大 size 拉取。",
		parameters: Type.Object({
			index: Type.String({ description: "索引，如 .ds-logs-spring-apps-*" }),
			query_body: Type.String({ description: "ES DSL JSON 字符串" }),
		}),
		execute: call("search"),
	});

	pi.registerTool({
		name: "testlog_search_trace",
		label: "测试环境链路日志",
		description: "测试环境按 traceId 查全链路应用日志（只读，返回按时间排序的结构化 JSON）。场景：跨服务链路定位（测试环境无 nginx 网关日志）。约束：trace_id 用真实链路 id；size 缺省 100。禁止：编造 traceId、替代 testlog_search 做关键字搜索。",
		parameters: Type.Object({
			trace_id: Type.String({ description: "链路 traceId" }),
			size: Type.Optional(Type.Number({ description: "返回条数，默认 100" })),
		}),
		execute: call("search_trace"),
	});

	pi.registerTool({
		name: "testlog_aggregate",
		label: "测试环境日志聚合",
		description: "测试环境 ES 聚合统计（只读，不返回 hits），index 同 testlog_search。场景：错误分布/频次统计。约束：agg_body 带时间范围；嵌套 ≤ 2 层。禁止：深嵌套多桶聚合、无时间范围全量聚合。",
		parameters: Type.Object({
			index: Type.String({ description: "索引" }),
			agg_body: Type.String({ description: "聚合 DSL JSON 字符串" }),
		}),
		execute: call("aggregate"),
	});

	pi.registerTool({
		name: "testlog_list_indices",
		label: "测试环境索引列表",
		description: "列出测试环境索引名（只读，按 _index 聚合）。场景：拿不准索引名时确认。约束：pattern 缺省 logs-*。禁止：反复调用探测——一次会话最多 1 次。",
		parameters: Type.Object({ pattern: Type.Optional(Type.String({ description: "索引 pattern，默认 logs-*" })) }),
		execute: call("list_indices"),
	});
}
