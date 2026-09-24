// channel-wecom.ts — 企微智能机器人 WS 双向渠道（配置驱动，全部来自 workspace.json wecomChannel 节）。
// enabled:false 时零副作用。收：WS 帧归一化 → 路由到工单/全局会话；发：流式回复/主动推送。
import { WSClient, generateReqId, type WsFrame } from "@wecom/aibot-node-sdk";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ponytail: 配置形状与 workspace.json wecomChannel 节一一对应，不引入新配置体系
export interface WecomChannelCfg {
	enabled: boolean;
	botId: string;
	secret: string;
	wsUrl?: string;
	defaultRole?: string; // 消息路由到的角色，默认 analyst
}

export const readWecomChannel = (wfRoot: string, wsFile: string): WecomChannelCfg | null => {
	try {
		const cfg = JSON.parse(readFileSync(wsFile, "utf8")).wecomChannel as WecomChannelCfg | undefined;
		if (!cfg?.enabled || !cfg.botId || !cfg.secret) return null;
		return { defaultRole: "analyst", wsUrl: "wss://openws.work.weixin.qq.com", ...cfg };
	} catch { return null; }
};

interface Inbound { chatId: string; isGroup: boolean; text: string; replyFrame: WsFrame }

/** 企微帧 → 归一化进站消息（群聊剥 @机器人 前缀；非文本/空文本返回 null） */
export function normalizeInbound(frame: WsFrame): Inbound | null {
	const b = (frame.body ?? {}) as any;
	const isGroup = b.chattype === "group";
	const chatId = isGroup ? b.chatid : b.from?.userid;
	if (!chatId || b.msgtype !== "text") return null;
	let text: string = b.text?.content ?? "";
	if (isGroup) text = text.replace(/^@\S+\s*/, "");
	return text.trim() ? { chatId, isGroup, text, replyFrame: frame } : null;
}

export class WecomChannel {
	private client: WSClient;
	constructor(private cfg: WecomChannelCfg) {
		this.client = new WSClient({ botId: cfg.botId, secret: cfg.secret, maxReconnectAttempts: -1 });
	}
	connect(onMessage: (chatId: string, text: string, isGroup: boolean, reply: (md: string) => Promise<void>) => void): void {
		this.client.on("message", (frame: WsFrame) => {
			const msg = normalizeInbound(frame);
			if (!msg) return;
			onMessage(msg.chatId, msg.text, msg.isGroup, async (md) => {
				await this.client.replyStream(msg.replyFrame, generateReqId("r"), md, true);
			});
		});
		this.client.connect();
	}
	/** 主动推送（阶段完成通知等）：chatId = 单聊 userid 或群 chatid */
	async push(chatId: string, markdown: string): Promise<void> {
		await this.client.sendMessage(chatId, { msgtype: "markdown", markdown: { content: markdown } });
	}
}

/** 从 workspace.json 读当前项目渠道配置（kernel 启动时调用） */
export function loadWecomChannel(wfRoot: string, project: string): { channel: WecomChannel; cfg: WecomChannelCfg } | null {
	const f = join(wfRoot, "projects", project, "workspace.json");
	const cfg = readWecomChannel(wfRoot, f);
	return cfg ? { channel: new WecomChannel(cfg), cfg } : null;
}

// 单例管理：/wecom-channel/save 热重连用（disconnect 旧实例 → 新配置重建）
let activeChannel: WecomChannel | null = null;
export function connectWecom(wfRoot: string, project: string, onMessage: (chatId: string, text: string, isGroup: boolean, reply: (md: string) => Promise<void>) => void): boolean {
  activeChannel?.disconnect();
  const loaded = loadWecomChannel(wfRoot, project);
  if (!loaded) return false;
  activeChannel = loaded.channel;
  loaded.channel.connect(onMessage);
  return true;
}
export function disconnectWecom(): void { activeChannel?.disconnect(); activeChannel = null; }
