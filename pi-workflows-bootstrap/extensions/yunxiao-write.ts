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

class StdioMcp {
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

	async callTool(name: string, args: Record<string, unknown>): Promise<string> {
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
		const result = r.result as { content?: { type: string; text?: string }[] };
		return (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n") || JSON.stringify(r.result);
	}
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
			const text = await mcp.callTool("create_work_item", args);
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
			const text = await mcp.callTool("update_work_item", { organizationId: cfg.orgId, workItemId: params.workItemId, updateWorkItemFields: fieldUpdates });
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
