// 生产环境日志 MCP 桥：stdio 起 elastic_mcp/server.py，暴露只读查询工具。
// 与 elastic-test-mcp.ts（测试环境）同构：search / search_trace / aggregate / list_indices + nginx 三件。
// 差异：生产走 staging-hlk 反代 https://stghlk.meiguanjia.net/es（es_proxy.py 注入 elastic 凭据，
// 桥不感知认证）；app 日志 index=logs-spring_logs_hlk*，nginx 网关 index=logs-nginx_gateway_admin*。
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";

// H2：本机路径不进仓库（2026-12-09 G1 去默认值）——CMD/SCRIPT 必须经 ~/.pi/workspaces/.env 注入
// （ELASTIC_PROD_MCP_CMD / ELASTIC_PROD_MCP_SCRIPT）；缺失时扩展不注册工具并报错，不再回落到某台机器的硬编码路径。
const SERVER_CMD = process.env.ELASTIC_PROD_MCP_CMD ?? "";
const SERVER_SCRIPT = process.env.ELASTIC_PROD_MCP_SCRIPT ?? "";
const INIT_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 60_000;
const DEFAULT_APP_INDEX = "logs-spring_logs_hlk*";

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

export default function elasticProdMcp(pi: ExtensionAPI) {
	if (!SERVER_CMD || !SERVER_SCRIPT) {
		console.error("[elastic-prod-mcp] 缺少 ELASTIC_PROD_MCP_CMD / ELASTIC_PROD_MCP_SCRIPT 环境变量，本扩展不注册工具（在 ~/.pi/workspaces/.env 配置后重启内核）");
		return;
	}
	// 白名单：只读查询（与 server.py 的 MCP 工具同名；search/aggregate 缺省 index 补 app 日志流）
	// G2 三段式：描述 = 场景 + 约束 + 禁止（规范见 extensions/README.md）——只读查询；必须带时间范围；禁止无范围深翻。
	const call = (name: string, defaults?: Record<string, unknown>) => async (_id: string, params: Record<string, unknown>) => {
		try {
			const args = { ...(defaults ?? {}), ...Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== "")) };
			const text = await mcp.callTool(name, args);
			return { content: [{ type: "text" as const, text: text.slice(0, 60_000) }], details: {} };
		} catch (e: any) {
			return { content: [{ type: "text" as const, text: `ELASTIC_PROD_ERROR: ${e.message}` }], details: {}, isError: true as const };
		}
	};

	pi.registerTool({
		name: "prodlog_search",
		label: "生产环境日志搜索",
		description: "生产环境 ES 原始日志查询（只读）。场景：排查线上报错、验证发布后日志。约束：query_body 必须带时间范围（@timestamp range 过滤，如最近 1 小时）；多服务用 message.service 过滤；size ≤ 1000；index 用 logs-spring_logs_hlk*（慧来客微服务日志，缺省）或 logs-nginx_gateway_admin*（nginx 网关日志）；query_body 是 ES DSL JSON 字符串。禁止：不带时间范围的全量深翻、超大 size 拉取——会拖垮生产 ES。",
		parameters: Type.Object({
			index: Type.Optional(Type.String({ description: "索引，默认 logs-spring_logs_hlk*" })),
			query_body: Type.String({ description: "ES DSL JSON 字符串" }),
		}),
		execute: call("search", { index: DEFAULT_APP_INDEX }),
	});

	pi.registerTool({
		name: "prodlog_search_trace",
		label: "生产环境链路日志",
		description: "生产环境按 traceId 查全链路日志（只读）：应用日志（logs-spring_logs_hlk*）+ nginx 网关日志（logs-nginx_gateway_admin*），返回按时间排序的结构化 JSON。场景：有真实 traceId（从报错响应/日志里取）时定位跨服务链路。约束：trace_id 必须是真实存在的链路 id，不要猜；size 缺省 100。禁止：无 traceId 凭空编造调用、用它替代 prodlog_search 做关键字搜索。",
		parameters: Type.Object({
			trace_id: Type.String({ description: "链路 traceId" }),
			size: Type.Optional(Type.Number({ description: "返回条数，默认 100" })),
		}),
		execute: call("search_trace"),
	});

	pi.registerTool({
		name: "prodlog_aggregate",
		label: "生产环境日志聚合",
		description: "生产环境 ES 聚合统计（只读，不返回 hits）。场景：统计错误码分布、QPS 趋势等汇总口径。约束：agg_body 必须带时间范围聚合；层级 ≤ 2 层嵌套桶；index 同 prodlog_search。禁止：深层多桶嵌套聚合、大 cardinality 子聚合、不带时间范围的全量聚合——生产 ES 拒绝深翻，违规会被限流。",
		parameters: Type.Object({
			index: Type.Optional(Type.String({ description: "索引，默认 logs-spring_logs_hlk*" })),
			agg_body: Type.String({ description: "聚合 DSL JSON 字符串" }),
		}),
		execute: call("aggregate", { index: DEFAULT_APP_INDEX }),
	});

	pi.registerTool({
		name: "prodlog_list_indices",
		label: "生产环境索引列表",
		description: "列出生产环境索引名（只读，_cat/indices）。场景：拿不准索引名时先看一眼再查。约束：pattern 缺省 logs-*。禁止：当作常规探测工具反复调用——一次会话最多查 1 次。",
		parameters: Type.Object({ pattern: Type.Optional(Type.String({ description: "索引 pattern，默认 logs-*" })) }),
		execute: call("list_indices"),
	});

	pi.registerTool({
		name: "prodlog_nginx_slow_requests",
		label: "生产网关慢请求",
		description: "查生产 nginx 网关慢请求（只读，logs-nginx_gateway_admin*，按 request_time 倒序）。场景：定位慢接口/超时问题。约束：minutes 缺省最近 15 分钟，不要一次拉太久窗口；size ≤ 200。禁止：无时间窗口的全量翻取。",
		parameters: Type.Object({
			min_seconds: Type.Optional(Type.Number({ description: "最小耗时阈值（秒），默认 1.0" })),
			minutes: Type.Optional(Type.Number({ description: "查询最近 N 分钟，默认 15" })),
			uri_keyword: Type.Optional(Type.String({ description: "URI 关键词过滤，为空不过滤" })),
			size: Type.Optional(Type.Number({ description: "最大返回条数，默认 50" })),
		}),
		execute: call("nginx_slow_requests"),
	});

	pi.registerTool({
		name: "prodlog_nginx_stats",
		label: "生产网关统计",
		description: "生产 nginx 网关最近 N 分钟请求统计（只读，QPS/状态码/耗时分布）。场景：发布后健康度观察、故障面评估。约束：minutes 缺省 15。禁止：超长窗口（>24h）统计——用 prodlog_aggregate 带时间范围做。",
		parameters: Type.Object({
			minutes: Type.Optional(Type.Number({ description: "统计最近 N 分钟，默认 15" })),
			uri_keyword: Type.Optional(Type.String({ description: "URI 关键词过滤，为空不过滤" })),
		}),
		execute: call("nginx_stats"),
	});

	pi.registerTool({
		name: "prodlog_nginx_slow_to_trace",
		label: "生产网关慢请求追链路",
		description: "生产 nginx 慢请求 → 关联后端 traceId + 慢 SQL（只读，app 日志同时间段匹配）。场景：从慢请求入口追到具体后端链路与 SQL。约束：minutes 缺省 15；先从 prodlog_nginx_slow_requests 拿到具体请求再追。禁止：无目标泛追全量请求。",
		parameters: Type.Object({
			min_seconds: Type.Optional(Type.Number({ description: "Nginx 请求耗时阈值（秒），默认 5.0" })),
			minutes: Type.Optional(Type.Number({ description: "查询最近 N 分钟，默认 15" })),
			uri_keyword: Type.Optional(Type.String({ description: "URI 关键词过滤，如 user_kpi/total" })),
			size: Type.Optional(Type.Number({ description: "最大返回慢请求数，默认 20" })),
		}),
		execute: call("nginx_slow_to_trace"),
	});
}
