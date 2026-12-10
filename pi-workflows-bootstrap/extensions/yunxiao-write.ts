// 云效写路径：只放行 create/update_work_item，空间/类型钉死项目配置，必须过人工闸门。
// 与 yunxiao-mcp.ts（只读）并存；写令牌由 kernel 闸门签发（YUNXIAO_WRITE_TOKEN，一次性、5 分钟过期）。
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";

const SERVER_CMD = "npx";
const SERVER_ARGS = ["-y", "alibabacloud-devops-mcp-server"];
const INIT_TIMEOUT_MS = 90_000;
const CALL_TIMEOUT_MS = 120_000;
// 写路径白名单：create/update 工单 + 评论（评论是低风险追加写，仍过闸门）；attachment 上传需要时再放
const ALLOWED = /^create_work_item$|^update_work_item$|^create_work_item_comment$/;

type JsonRpcResp = { id?: number | string | null; result?: unknown; error?: { message?: string } };

export class StdioMcp {
	private child: ChildProcess | null = null;
	private nextId = 1;
	private pending = new Map<number, (r: JsonRpcResp) => void>();
	private buffer = "";
	private inited: Promise<void> | null = null;

	private ensureChild(): ChildProcess {
		if (this.child && this.child.exitCode === null) return this.child;
		const child = spawn(SERVER_CMD, SERVER_ARGS, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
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
			const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`云效 MCP ${method} 超时 (${timeoutMs / 1000}s)`)); }, timeoutMs);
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

	/** 兼容旧调用面：只返回文本；业务级失败（isError）也原样返回给模型，旧行为不变 */
	async callTool(name: string, args: Record<string, unknown>): Promise<string> {
		return (await this.callToolResult(name, args)).text;
	}
	
	/** 带业务结果的调用：MCP tools/call 即使 isError:true 在 JSON-RPC 层也是「正常返回」——审计必须看 isError，否则业务失败会被记成成功 */
	async callToolResult(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
		if (!ALLOWED.test(name)) throw new Error(`拒绝调用 ${name}：写扩展只允许 create_work_item/update_work_item`);
		// 窗口令牌：YUNXIAO_TOKEN_UNTIL（ms epoch）内可连续写 N 单；窗口内新草稿仍生成，供审阅/丢弃，不阻塞
		const until = Number(process.env.YUNXIAO_TOKEN_UNTIL ?? 0);
		if (!(until > Date.now())) {
			// 无令牌：记录草稿供人工审阅，拒绝执行（kernel /yunxiao/confirm 签发 10 分钟写窗口）
			process.env.YUNXIAO_WRITE_DRAFT = JSON.stringify({ tool: name, args, at: new Date().toISOString() });
			throw new Error("已生成待确认草稿（UI 确认条或 POST /yunxiao/confirm {ok:true} 放行 10 分钟写窗口后重试）");
		}
		await this.ready();
		const r = await this.rpc("tools/call", { name, arguments: args }, CALL_TIMEOUT_MS);
		if (r.error) throw new Error(r.error.message ?? `${name} 失败`);
		const result = r.result as { content?: { type: string; text?: string }[]; isError?: boolean };
		const text = (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n") || JSON.stringify(r.result);
		return { text, isError: result?.isError === true };
	}
}

// ---------- 云效写操作审计（PLAN-TEAM-DEPLOY A2 遗留：写操作记 operator，与内核 core/audit.ts 同口径） ----------
// 本文件随 bootstrap 分发到运行时，与内核 src/ 不同源——不能 import 内核 audit/auth，写入逻辑自包含，
// 字段口径对齐 core/audit.ts（JSONL：ts/operator/action/object/detail；截断 64/64/200/500；失败不阻断主流程）。
// operator/工单号经 globalThis 桥读内核 ALS（内核写入方：runWithOperator / runRole 包装层 runWithTicket，
// 见 src/core/call-context.ts）：developer 在阶段执行中触发工具调用时，上下文沿 advance→execStage→prompt
// 的 await 链仍在，operator 即推单/确认的人；无请求上下文（定时任务）回退 legacy（口径同 currentOperator）。
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

interface BridgeShape { operator?: { getStore?: () => string | undefined }; ticket?: { getStore?: () => string | undefined } }
/** 从 globalThis 桥读内核调用上下文；无桥/无上下文回退 legacy */
export function callContextOf(g: { __piCallContext?: BridgeShape } = globalThis as never): { operator: string; ticketId: string } {
	return {
		operator: g.__piCallContext?.operator?.getStore?.() || "legacy",
		ticketId: g.__piCallContext?.ticket?.getStore?.() || "",
	};
}
/** 工单号兑底提取：云效 create 参数里没有本地工单号，从标题/描述自带的 HLKCRM-xxx 提取 */
export function yxTicketFrom(...texts: (string | undefined)[]): string {
	for (const t of texts) { const m = t ? /HLKCRM-\d+/i.exec(t) : null; if (m) return m[0].toUpperCase(); }
	return "";
}
/** 云效返回里提取任务标识（JSON 形态取 id/serialNumber；文本形态截断兑底——审计宁可有值不空） */
export function extractWorkitemId(text: string): string {
	try { const j = JSON.parse(text) as Record<string, unknown> as Record<string, any>; return String(j?.id ?? j?.workitem?.id ?? j?.serialNumber ?? j?.workitem?.serialNumber ?? ""); }
	catch { return text.replace(/\s+/g, " ").slice(0, 64); }
}
export interface YxWriteAudit { action: "yunxiao.create" | "yunxiao.create-child" | "yunxiao.update"; ticketId: string; objectId: string; title: string; extra?: string; ok?: boolean; note?: string }
/** 追加一条审计：operator=桥取的当前操作者；object=工单号（显式 > 桥 > 标题提取 > 云效对象 id 兑底）；detail=云效 id/标题/补充 */
export function auditYunxiaoWrite(e: YxWriteAudit, wfRoot = process.env.PI_WORKFLOWS_ROOT ?? join(homedir(), ".pi/workspaces/pi-workflows")): void {
	try {
		const ctx = callContextOf();
		mkdirSync(wfRoot, { recursive: true });
		const entry = {
			ts: new Date().toISOString(),
			operator: String(ctx.operator).slice(0, 64),
			action: String(e.action).slice(0, 64),
			object: String(e.ticketId || ctx.ticketId || e.objectId).slice(0, 200),
			// ok=false：云效返回 isError（业务级失败：配额/权限/校验等）——审计照记（谁尝试写了什么），但不得看成成功
			ok: e.ok !== false,
			detail: String(`云效任务 ${e.objectId}${e.title ? `「${e.title}」` : ""}${e.extra ? `；${e.extra}` : ""}${e.ok === false ? "；未成功" : ""}${e.note ? `：${e.note}` : ""}`).slice(0, 500),
		};
		appendFileSync(join(wfRoot, "audit.log"), JSON.stringify(entry) + "\n");
	} catch (err) { console.error("[audit] 云效写操作审计写入失败:", (err as Error).message); }
}

export default function yunxiaoWrite(pi: ExtensionAPI) {
	if (!process.env.YUNXIAO_ACCESS_TOKEN && process.env.YUNXIAO_TOKEN) process.env.YUNXIAO_ACCESS_TOKEN = process.env.YUNXIAO_TOKEN;
	if (!process.env.YUNXIAO_ACCESS_TOKEN) return; // ponytail: 未配 token 静默跳过
	const mcp = new StdioMcp();

	pi.registerTool({
		name: "yunxiao_create_task",
		label: "云效创建工单",
		description: "在云效创建一个开发任务（受人工闸门保护，写令牌由 kernel 注入）。spaceId/taskTypeId 已钉定，不要传。",
		parameters: Type.Object({
			subject: Type.String({ description: "工单标题" }),
			description: Type.String({ description: "Markdown 描述" }),
			parentWorkItemId: Type.Optional(Type.String({ description: "父工单 ID（挂到需求/父任务下）" })),
			assignedTo: Type.Optional(Type.String({ description: "负责人用户 ID（云效 create_work_item 必填，不传则用空间 defaultAssignee）" })),
		}),
		execute: async (_id, params) => {
			const cfg = JSON.parse(process.env.YUNXIAO_SPACE_CONFIG ?? "{}");
			const args: Record<string, unknown> = {
				organizationId: cfg.orgId,
				spaceId: cfg.spaceId,
				subject: params.subject,
				description: params.description,
				formatType: "MARKDOWN",
				workitemTypeId: cfg.taskTypeId,
				...(params.assignedTo || cfg.defaultAssignee
					? { assignedTo: params.assignedTo ?? cfg.defaultAssignee }
					// 临时 shim：云效 create_work_item 必填 assignedTo；未配置时回退空间管理员（李璇彬），后续由 workspace.json yunxiao.defaultAssignee 正式化
					: { assignedTo: process.env.YUNXIAO_DEFAULT_ASSIGNEE ?? "68ec74a419f260d93e7bbe2f" }),
				// 云效 create_work_item 入参键是 parentId（MCP schema zod 剥离未知键，parentWorkItemId 会被丢弃导致父子挂接失败）
				...(params.parentWorkItemId ? { parentId: params.parentWorkItemId } : {}),
				// 任务类型（id e9fba0c0f74301ff43352b1ce5）与优先级（priority）为该空间任务类型必填字段；
				// 键用字段 id、值用选项 identifier；优先 workspace.json yunxiao.defaultCustomFields，未配置时 shim 兜底
				...(cfg.defaultCustomFields
					? { customFieldValues: cfg.defaultCustomFields }
					: { customFieldValues: { "e9fba0c0f74301ff43352b1ce5": "开发任务", "priority": "0153d2b926b781207ce1ffb0b8" } }),
			};
			const { text, isError } = await mcp.callToolResult("create_work_item", args);
			// A2：写操作落审计（operator/工单号经内核 ALS 桥；失败不阻断主流程）；父子以 parentWorkItemId 区分动作
			auditYunxiaoWrite({
				ok: !isError,
				note: isError ? text.replace(/\s+/g, " ").slice(0, 160) : "",
				action: params.parentWorkItemId ? "yunxiao.create-child" : "yunxiao.create",
				ticketId: yxTicketFrom(params.subject, params.description),
				objectId: extractWorkitemId(text),
				title: params.subject,
				extra: params.parentWorkItemId ? `父工单 ${params.parentWorkItemId}` : "",
			});
			return { content: [{ type: "text", text: text.slice(0, 20_000) }] };
		},
	});

	pi.registerTool({
		name: "yunxiao_update_task",
		label: "云效更新工单",
		description: "更新一个云效工单字段（受人工闸门保护）。",
		parameters: Type.Object({
			workItemId: Type.String({ description: "工单 ID（openWorkitemIdentifier）" }),
			status: Type.Optional(Type.String({ description: "目标状态标识（如 已完成=100014、处理中=100010）" })),
			assignedTo: Type.Optional(Type.String({ description: "负责人用户 ID" })),
			plannedStartAt: Type.Optional(Type.String({ description: "计划开始时间，格式 yyyy-MM-dd HH:mm:ss（写字段 79）" })),
			plannedEndAt: Type.Optional(Type.String({ description: "计划完成时间，格式 yyyy-MM-dd HH:mm:ss（写字段 80）" })),
		}),
		execute: async (_id, params) => {
			const cfg = JSON.parse(process.env.YUNXIAO_SPACE_CONFIG ?? "{}");
			const customFieldValues: Record<string, string> = {};
			if (params.plannedStartAt) customFieldValues["79"] = params.plannedStartAt;
			if (params.plannedEndAt) customFieldValues["80"] = params.plannedEndAt;
			// shim：流转已完成（100014）时默认计划开始/完成=当日，显式传参优先（字段 79/80 为该类型必填展示字段）
			if (params.status === "100014" || params.status === "已完成") {
				const now = new Date();
				const pad = (n: number) => String(n).padStart(2, "0");
				const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
				customFieldValues["79"] ??= `${day} 00:00:00`;
				customFieldValues["80"] ??= `${day} 23:59:59`;
			}
			const fieldUpdates: Record<string, unknown> = {};
			if (params.status) fieldUpdates.status = params.status;
			if (params.assignedTo) fieldUpdates.assignedTo = params.assignedTo;
			if (Object.keys(customFieldValues).length) fieldUpdates.customFieldValues = customFieldValues;
			const { text, isError } = await mcp.callToolResult("update_work_item", { organizationId: cfg.orgId, workItemId: params.workItemId, updateWorkItemFields: fieldUpdates });
			// A2：写操作落审计（同 create 口径；workItemId 是云效 id，工单号优先从返回回显里提，object 再兑底桥上的当前工单）
			auditYunxiaoWrite({
				ok: !isError,
				note: isError ? text.replace(/\s+/g, " ").slice(0, 160) : "",
				action: "yunxiao.update",
				ticketId: yxTicketFrom(text),
				objectId: params.workItemId,
				title: "",
				extra: Object.keys(fieldUpdates).length ? `更新字段 ${Object.keys(fieldUpdates).join("/")}` : "",
			});
			return { content: [{ type: "text", text: text.slice(0, 20_000) }] };
		},
	});

	pi.registerTool({
		name: "yunxiao_create_comment",
		label: "云效工单评论",
		description: "给云效工单写一条评论（受人工闸门保护，写令牌由 kernel 注入）。workItemId 用 openWorkitemIdentifier（从工单 URL 或 get_work_item 取）。",
		parameters: Type.Object({
			workItemId: Type.String({ description: "工单 ID（openWorkitemIdentifier）" }),
			content: Type.String({ description: "评论正文（Markdown）" }),
		}),
		execute: async (_id, params) => {
			const cfg = JSON.parse(process.env.YUNXIAO_SPACE_CONFIG ?? "{}");
			const text = await mcp.callTool("create_work_item_comment", { organizationId: cfg.orgId, workItemId: params.workItemId, content: params.content });
			return { content: [{ type: "text", text: text.slice(0, 20_000) }] };
		},
	});
}
