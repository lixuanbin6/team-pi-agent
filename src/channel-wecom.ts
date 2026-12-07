// channel-wecom.ts — 企微智能机器人 WS 渠道（多频道：每个 bot 独立凭据+角色，配置全在 workspace.json）。
// enabled:false 或缺配置的频道零副作用。
import { WSClient, generateReqId, type WsFrame } from "@wecom/aibot-node-sdk";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkSendableFile } from "./wecom-file-policy";

export type ReplyPayload = string | { file: string }; // 文本回复 或 文件回复（绝对路径）

export interface WecomChannelCfg {
	name: string;        // 频道名（显示用，如"日志机器人"）
	botId: string;
	secret: string;
	role: string;        // 消息路由到的角色（固定机器人干固定的活）
	wsUrl?: string;
	enabled?: boolean;
}

export const readWecomChannels = (wsFile: string): WecomChannelCfg[] => {
	try {
		const cfg = JSON.parse(readFileSync(wsFile, "utf8"));
		// 兼容旧单频道节点
		if (cfg.wecomChannel && cfg.wecomChannel.enabled) {
			const c = cfg.wecomChannel;
			return [{ name: "企微", botId: c.botId, secret: c.secret, role: c.defaultRole ?? "analyst", wsUrl: c.wsUrl, enabled: true }];
		}
		return (cfg.wecomChannels ?? []).filter((c: WecomChannelCfg) => c.enabled !== false && c.botId && c.secret);
	} catch { return []; }
};

export class WecomChannel {
	private client: WSClient;
	// 文件回复允许的根目录：频道会话不属于任何工单，根 = 频道所属工作区的 repo。为空 = 禁发一切文件（fail-closed）。
	constructor(public cfg: WecomChannelCfg, private allowedRoots: string[] = []) {
		this.client = new WSClient({ botId: cfg.botId, secret: cfg.secret, maxReconnectAttempts: -1 });
	}
	connect(onMessage: (cfg: WecomChannelCfg, chatId: string, text: string, reply: (payload: ReplyPayload) => Promise<void>) => void): void {
		this.client.on("message", (frame: WsFrame) => {
			const b = (frame.body ?? {}) as any;
			const isGroup = b.chattype === "group";
			const chatId = isGroup ? b.chatid : b.from?.userid;
			if (!chatId || b.msgtype !== "text") return;
			let text: string = b.text?.content ?? "";
			if (isGroup) text = text.replace(/^@\S+\s*/, "");
			if (text.trim()) onMessage(this.cfg, chatId, text, async (payload: ReplyPayload) => {
				if (typeof payload !== "string" && payload?.file) {
					await this.replyFile(frame, payload.file);
					return;
				}
				await this.client.replyStream(frame, generateReqId("r"), payload as string, true);
			});
		});
		this.client.connect();
	}

	// ponytail: 文件回复——uploadMedia 拿 media_id 后 replyMedia 回文件消息；仅放行 docs/ 下 .md 文件（防诱导发任意文件）
	async replyFile(frame: WsFrame, filePath: string): Promise<void> {
		const resolved = await this.resolveFile(filePath);
		if (!resolved.ok) {
			await this.client.replyStream(frame, generateReqId("r"), `⚠ 文件发送被拒绝：${resolved.reason}`, true);
			return;
		}
		try {
			const buf = readFileSync(resolved.path!);
			const media = await this.client.uploadMedia(buf, { type: "file", filename: resolved.name! });
			const mediaId = (media as any)?.media_id;
			if (!mediaId || typeof mediaId !== "string") throw new Error(`uploadMedia 未返回 media_id: ${JSON.stringify(media).slice(0, 200)}`);
			await this.client.replyMedia(frame as any, "file", mediaId); // 传完整 frame：reply 内部取 frame.headers.req_id（传 headers 会嵌套取空 → invalid req_id）
		} catch (e: any) {
			await this.client.replyStream(frame, generateReqId("r"), `⚠ 文件发送失败：${e.message}`, true);
		}
	}

	// 主动推送文件（定时任务/通知用）：chatId = 单聊 userid 或群 chatid
	async pushFile(chatId: string, filePath: string): Promise<void> {
		const resolved = await this.resolveFile(filePath);
		if (!resolved.ok) throw new Error(`文件推送被拒绝：${resolved.reason}`);
		const buf = readFileSync(resolved.path!);
		const media = await this.client.uploadMedia(buf, { type: "file", filename: resolved.name! });
		const mediaId = (media as any)?.media_id ?? (media as any)?.data?.media_id ?? (media as any);
		if (!mediaId || typeof mediaId !== "string") throw new Error(`uploadMedia 未返回 media_id: ${JSON.stringify(media).slice(0, 200)}`);
		await this.client.sendMediaMessage(chatId, "file", mediaId);
	}

	// 文件安全解析：realpath 后必须落在允许的根内、且在 docs/ 目录下、是 .md 普通文件、不超限。
	// 判定逻辑在 wecom-file-policy.ts（纯函数 + 单测）。频道消息是不可信输入，规则不靠模型或用户文本决定。
	private resolveFile(filePath: string): Promise<{ ok: true; path: string; name: string } | { ok: false; reason: string }> {
		return Promise.resolve(checkSendableFile(filePath, { roots: this.allowedRoots }));
	}
	disconnect(): void { try { this.client.disconnect(); } catch {} }
	/** 主动推送（阶段完成通知）：chatId = 单聊 userid 或群 chatid */
	async push(chatId: string, markdown: string): Promise<void> {
		await this.client.sendMessage(chatId, { msgtype: "markdown", markdown: { content: markdown } });
	}
}

// 多频道实例管理：按 name 索引，save/reload 时全断重连
const active = new Map<string, WecomChannel>();
// 文件回复允许的根：wsFile 是 <WF_ROOT>/projects/<工作区>/workspace.json 或 agents/<名>/workspace.json
//   → repo 在其同级。推导不出来（路径形态不符）时返回空数组 = 禁发一切文件，而不是放开。
export function allowedRootsFor(wfRoot: string, wsFile: string): string[] {
	try {
		const parent = join(wsFile, "..");
		const repo = join(parent, "repo");
		return [repo];
	} catch { return []; }
}
export function connectAll(wfRoot: string, wsFile: string, onMessage: (cfg: WecomChannelCfg, chatId: string, text: string, reply: (md: string) => Promise<void>) => void): number {
	disconnectAll();
	const roots = allowedRootsFor(wfRoot, wsFile);
	let n = 0;
	for (const cfg of readWecomChannels(wsFile)) {
		if (active.has(cfg.name)) continue; // 同名去重
		const ch = new WecomChannel(cfg, roots);
		ch.connect(onMessage);
		active.set(cfg.name, ch);
		n++;
	}
	return n;
}
export function disconnectAll(): void {
	for (const ch of active.values()) ch.disconnect();
	active.clear();
}
