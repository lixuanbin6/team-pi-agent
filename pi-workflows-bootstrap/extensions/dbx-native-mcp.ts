// dbx-native-mcp.ts — DBX 原生工具模式：tools/list 的每个 DBX 工具注册为独立原生工具（非 dbx_call 透传）。
// 端点/token：env DBX_WEB_URL/DBX_WEB_PASSWORD 优先，回落 ~/.pi/agent/mcp.json 的 dbx 节。
// 工具面：只读工具（list_/describe_/show_/get_/search_/select_/query）+ 事务控制（begin/commit/rollback）——
//   事务控制必须放行：DBX MCP 的写落在会话事务里，不显式 COMMIT 会在会话结束回滚（曾致「写成功但未持久化」假象）；
//   连接管理等其余写工具仍跳过（结构变更走人工评审）。
// 韧性（2026-11-24）：HTTP >=400 抛明确错误（不再静默空响应导致 401 幻影）；DBX 不在线时后台重试注册，
//   工具清单进程级缓存——DBX 短暂离线后建的会话也能注册（execute 惰性重连，错误信息可读）。
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const READ_ONLY = /^(dbx_)?(list_|describe_|show_|get_|search_|select_|query)/i;
const TRANSACTIONAL = /^(dbx_)?(begin_transaction|commit_transaction|rollback)$/i;
const WRITE_SQL = /^\s*(insert|update|delete|merge|create|alter|drop|truncate|grant|revoke|comment)\b/i;

type DbxTool = { name: string; description?: string; inputSchema?: unknown };
type DbxEndpoint = { url: string; authorization?: string };

function dbxEndpoint(): DbxEndpoint {
	const envUrl = process.env.DBX_WEB_URL;
	const envTok = process.env.DBX_WEB_PASSWORD ?? process.env.DBX_WEB_TOKEN;
	if (envUrl) return { url: `${envUrl.replace(/\/$/, "")}/mcp`, authorization: envTok ? `Bearer ${envTok}` : undefined };
	try {
		const cfg = JSON.parse(readFileSync(join(homedir(), ".pi/agent/mcp.json"), "utf8"));
		const srv = cfg.mcpServers?.dbx;
		if (srv?.url) return { url: srv.url, authorization: srv.authorization ?? srv.headers?.Authorization ?? srv.headers?.authorization };
	} catch { /* mcp.json 不存在时走默认 */ }
	return { url: "http://127.0.0.1:5225/mcp" };
}

let sessionId = "";
let manualTx = false; // begin_transaction 显式开启后，交由 agent 自己 commit/rollback，不再自动提交
let lastError: string | null = null;
let cachedTools: DbxTool[] | null = null; // 内核进程级缓存（bun 模块缓存跨会话存活）：DBX 短暂离线也能注册

async function rpc(body: Record<string, unknown>, withId = true): Promise<any> {
	const ep = dbxEndpoint();
	const headers: Record<string, string> = { "content-type": "application/json", Accept: "application/json, text/event-stream" };
	if (ep.authorization) headers.Authorization = ep.authorization;
	if (sessionId) headers["mcp-session-id"] = sessionId;
	const r = await fetch(ep.url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
	const sid = r.headers.get("mcp-session-id");
	if (sid) sessionId = sid;
	const raw = await r.text();
	if (!raw.trim()) return {}; // notifications 返回 202 空 body
	if (r.status >= 400) throw new Error(`DBX HTTP ${r.status}: ${raw.slice(0, 140) || "（无响应体）"}——检查 DBX.app 是否在线、mcp.json 的 token 是否与 DBX「Web MCP」一致`);
	for (const line of raw.split("\n")) if (line.startsWith("data:") && line.includes("{")) { try { return JSON.parse(line.slice(5).trim()); } catch { /* 继续 */ } }
	try { return JSON.parse(raw); } catch { return {}; }
}

async function ensureInit(): Promise<void> {
	if (sessionId) return;
	const init = await rpc({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "team-pi-agent", version: "0.1.0" } } });
	if (init.error) throw new Error(init.error.message ?? "DBX initialize 失败");
	if (!init.result) throw new Error("DBX initialize 无有效响应（服务不在线或鉴权被拒）");
	await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, false);
}

// 写语句自动提交（agent 用 begin_transaction 显式开事务时不介入）：DBX 的写不 COMMIT 会在会话结束回滚
async function autoCommit(sql: string, hasCommitTool: boolean): Promise<string> {
	if (manualTx || !WRITE_SQL.test(sql) || !hasCommitTool) return "";
	try {
		await rpc({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name: "dbx_commit_transaction", arguments: {} } });
		return "\n\n（✅ 已自动 COMMIT——DBX MCP 的写不提交会在会话结束回滚）";
	} catch (e: any) {
		return `\n\n（⚠️ 自动 COMMIT 失败：${e.message}——数据可能未持久化，请用 DBX GUI 核对）`;
	}
}

export default function dbxNativeMcp(pi: ExtensionAPI) {
	const registered = new Set<string>();
	const registerAll = (tools: DbxTool[]) => {
		for (const t of tools) {
			if (!READ_ONLY.test(t.name) && !TRANSACTIONAL.test(t.name)) continue; // 连接管理等其余写工具跳过
			if (registered.has(t.name)) continue;
			registered.add(t.name);
			pi.registerTool({
				name: t.name,
				label: t.name.replace(/^dbx_/, ""),
				description: t.description ?? `${t.name}（DBX 数据库）`,
				// ponytail: MCP inputSchema 是 JSON Schema，typebox 产物同形，直通
				parameters: (t.inputSchema ?? { type: "object", properties: {} }) as any,
				execute: async (_id: string, p: any) => {
					try {
						if (!sessionId) await ensureInit();
						let r = await rpc({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name: t.name, arguments: p ?? {} } });
						if (r.error && /session|404/i.test(String(r.error.message ?? ""))) { sessionId = ""; await ensureInit(); r = await rpc({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name: t.name, arguments: p ?? {} } }); }
						if (r.error) throw new Error(r.error.message ?? `${t.name} 失败`);
						let out = (r.result?.content ?? []).map((c: any) => c.text ?? "").join("\n");
						// 写语句自动 COMMIT（begin_transaction 显式事务除外）
						const sql = String(p?.sql ?? p?.query ?? p?.statement ?? "");
						if (/execute|query|batch/i.test(t.name) && sql) out += await autoCommit(sql, registered.has("dbx_commit_transaction"));
						if (/begin_transaction/i.test(t.name)) manualTx = true;
						if (/commit_transaction|rollback$/i.test(t.name)) manualTx = false;
						return { content: [{ type: "text", text: out.slice(0, 60_000) }], details: {} };
					} catch (e: any) {
						lastError = e.message;
						return { content: [{ type: "text", text: `DBX_ERROR: ${e.message}` }], details: {}, isError: true as const };
					}
				},
			});
		}
	};

	// ---- 注册编排（2026-12-03 重写：修「重试循环攥着 stale pi」导致 DBX 工具永远注册不上）----
	// 背景：旧实现是模块级 IIFE + 40×30s 重试，闭包捕获的是某个会话的 pi。内核每次建会话都会重跑本工厂，
	//   旧 IIFE 攥着旧 pi 继续重试 → 每次都抛 "extension ctx is stale" → 重试形同虚设；
	//   且 cachedTools 只有「某次成功后」才有值，内核重启恰逢 DBX 不可达时缓存为空，之后每个会话都空手。
	// 现在：
	//   1) 工厂一进来就「同步」尝试一次 tools/list——DBX 在线时工具当场就位，不等后台循环；
	//   2) 失败才进后台重试，且重试绑定本实例：session_shutdown 即停；捕获 stale 错误也停（不再打死句柄）；
	//   3) 成功后回填进程级缓存 cachedTools，供后续会话在 DBX 短暂离线时同步注册。
	let disposed = false;
	let retryTimer: ReturnType<typeof setTimeout> | null = null;
	const stopRetry = () => { disposed = true; if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } };
	pi.on("session_shutdown", () => stopRetry());

	const loadAndRegister = async (): Promise<boolean> => {
		if (disposed) return false;
		try {
			await ensureInit();
			const list = await rpc({ jsonrpc: "2.0", id: Date.now(), method: "tools/list" });
			const tools = (list.result?.tools ?? []) as DbxTool[];
			const filtered = tools.filter((t) => READ_ONLY.test(t.name) || TRANSACTIONAL.test(t.name));
			if (!filtered.length) throw new Error("DBX tools/list 返回空（只读+事务过滤后）");
			cachedTools = filtered;      // 回填进程级缓存
			registerAll(filtered);
			lastError = null;
			return true;
		} catch (e: any) {
			lastError = e.message;
			const stale = /stale|session replacement/i.test(String(e?.message ?? ""));
			if (stale) { stopRetry(); return false; }   // 本实例已作废：停止，不再打 stale 句柄
			console.error("[dbx-native] 加载失败（稍后自动重试）:", e.message);
			return false;
		}
	};

	const scheduleRetry = (attempt: number) => {
		if (disposed || attempt >= 40) return;   // 30s × 40 ≈ 20 分钟
		retryTimer = setTimeout(async () => {
			retryTimer = null;
			if (disposed) return;
			if (await loadAndRegister()) return;
			if (disposed) return;
			scheduleRetry(attempt + 1);
		}, 30_000);
	};

	// 1) 进程级缓存命中 → 同步注册（DBX 短暂离线/重启窗口期会话不空手）
	if (cachedTools?.length) registerAll(cachedTools);
	// 2) 同步尝试拉最新清单：成功即有工具；失败不阻塞会话建立，交给后台重试
	void (async () => {
		if (await loadAndRegister()) return;
		scheduleRetry(1);
	})();
}