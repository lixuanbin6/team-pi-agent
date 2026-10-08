// channel-wecom.ts — 企微智能机器人 WS 渠道（多频道：每个 bot 独立凭据+角色，配置全在 workspace.json）。
// enabled:false 或缺配置的频道零副作用。
import { WSClient, generateReqId, type WsFrame } from "@wecom/aibot-node-sdk";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
	constructor(public cfg: WecomChannelCfg) {
		this.client = new WSClient({ botId: cfg.botId, secret: cfg.secret, maxReconnectAttempts: -1 });
	}
	connect(onMessage: (cfg: WecomChannelCfg, chatId: string, text: string, reply: (md: string) => Promise<void>) => void): void {
		this.client.on("message", (frame: WsFrame) => {
			const b = (frame.body ?? {}) as any;
			const isGroup = b.chattype === "group";
			const chatId = isGroup ? b.chatid : b.from?.userid;
			if (!chatId || b.msgtype !== "text") return;
			let text: string = b.text?.content ?? "";
			if (isGroup) text = text.replace(/^@\S+\s*/, "");
			if (text.trim()) onMessage(this.cfg, chatId, text, async (md: string) => {
				await this.client.replyStream(frame, generateReqId("r"), md, true);
			});
		});
		this.client.connect();
	}
	disconnect(): void { try { this.client.disconnect(); } catch {} }
	/** 主动推送（阶段完成通知）：chatId = 单聊 userid 或群 chatid */
	async push(chatId: string, markdown: string): Promise<void> {
		await this.client.sendMessage(chatId, { msgtype: "markdown", markdown: { content: markdown } });
	}
}

// 多频道实例管理：按 name 索引，save/reload 时全断重连
const active = new Map<string, WecomChannel>();
export function connectAll(wfRoot: string, wsFile: string, onMessage: (cfg: WecomChannelCfg, chatId: string, text: string, reply: (md: string) => Promise<void>) => void): number {
	disconnectAll();
	let n = 0;
	for (const cfg of readWecomChannels(wsFile)) {
		if (active.has(cfg.name)) continue; // 同名去重
		const ch = new WecomChannel(cfg);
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
