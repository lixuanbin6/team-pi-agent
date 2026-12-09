// channel-wecom.ts — 企微智能机器人 WS 渠道（多频道：每个 bot 独立凭据+角色，配置全在 workspace.json）。
// enabled:false 或缺配置的频道零副作用。
// CU-1：进站统一走 wecom-inbound（msgId 排重/聊天 id 提取/非文本提示限频）；secret 支持 secretEnv 引用。
import { WSClient, generateReqId, type WsFrame } from "@wecom/aibot-node-sdk";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkSendableFile } from "./wecom-file-policy";
import { createDeduper, createNudger, inboundChatId, inboundMsgId, type InboundBody } from "./wecom-inbound";
import { resolveChannelSecret } from "./wecom-secret";

export type ReplyPayload = string | { file: string }; // 文本回复 或 文件回复（绝对路径）

export interface WecomChannelCfg {
	name: string;        // 频道名（显示用，如"日志机器人"）
	botId: string;
	secret: string;      // resolveChannelSecret 解析后的真实值（仅内存）；盘上允许只存 secretEnv 引用
	secretEnv?: string;  // env 变量名（H8）：设置时 secret 从 process.env[secretEnv] 读取，不落盘
	role: string;        // 消息路由到的角色（固定机器人干固定的活）
	wsUrl?: string;
	enabled?: boolean;
}

// H8：secret 解析（secretEnv 优先读 env，兼容存量明文）。secret 取不到的频道不连接（fail-closed），日志可见。
export const readWecomChannels = (wsFile: string): WecomChannelCfg[] => {
	try {
		const cfg = JSON.parse(readFileSync(wsFile, "utf8"));
		// 兼容旧单频道节点
		if (cfg.wecomChannel && cfg.wecomChannel.enabled) {
			const c = cfg.wecomChannel;
			const secret = resolveChannelSecret(c);
			if (!secret) { console.error("[wecom] 旧单频道节点 secret 不可用（secretEnv 未设置），跳过连接"); return []; }
			return [{ name: "企微", botId: c.botId, secret, role: c.defaultRole ?? "analyst", wsUrl: c.wsUrl, enabled: true }];
		}
		const out: WecomChannelCfg[] = [];
		for (const c of cfg.wecomChannels ?? []) {
			if (c.enabled === false || !c.botId) continue;
			const secret = resolveChannelSecret(c);
			if (!secret) { console.error(`[wecom] 频道 ${c.name} 的 secret 不可用（secretEnv=${c.secretEnv ?? "-"} 未设置或为空），跳过连接`); continue; }
			out.push({ ...c, secret });
		}
		return out;
	} catch { return []; }
};

// 频道消息上行回调（CU-1 #1）：meta.group 区分群聊/私聊——会话映射与 convs 展示都要聊天维度。
export type WecomInboundListener = (cfg: WecomChannelCfg, chatId: string, text: string, reply: (payload: ReplyPayload) => Promise<void>, meta: { group: boolean }) => void;

// WSClient 用到的最小面（测试/隔离环境注入 fake 用；不改 SDK 包本身）。
export interface WecomClientLike {
	on(event: "message", cb: (frame: WsFrame) => void): unknown;
	connect(): unknown;
	disconnect(): void;
	replyStream(headers: unknown, streamId: string, content: string, finish?: boolean): Promise<unknown>;
	reply(headers: unknown, body: unknown, cmd?: string): Promise<unknown>;
	replyMedia(frame: unknown, msgtype: string, mediaId: string): Promise<unknown>;
	sendMessage(chatId: string, body: unknown): Promise<unknown>;
	sendMediaMessage(chatId: string, msgtype: string, mediaId: string): Promise<unknown>;
	uploadMedia(buf: Buffer, opts: { type: string; filename: string }): Promise<unknown>;
}
// 工厂可替换：saveWecomChannels/connectAll 的集成测试与真机隔离验证用 fake client，全链路不连真企微。
const defaultClientFactory = (cfg: WecomChannelCfg): WecomClientLike => new WSClient({ botId: cfg.botId, secret: cfg.secret, maxReconnectAttempts: -1 }) as unknown as WecomClientLike;
let clientFactory: (cfg: WecomChannelCfg) => WecomClientLike = defaultClientFactory;
export function setWecomClientFactory(f?: (cfg: WecomChannelCfg) => WecomClientLike): void { clientFactory = f ?? defaultClientFactory; }

export class WecomChannel {
	private client: WecomClientLike;
	// CU-1 #2/#4：msgId 排重表（近 200 条/10 分钟）与非文本提示限频器（同 chat 60s 一次），实例级生命周期随连接
	private dedupe = createDeduper();
	private nudge = createNudger();
	// 文件回复允许的根目录：频道会话不属于任何工单，根 = 频道所属工作区的 repo。为空 = 禁发一切文件（fail-closed）。
	constructor(public cfg: WecomChannelCfg, private allowedRoots: string[] = [], client?: WecomClientLike) {
		this.client = client ?? clientFactory(cfg);
	}
	connect(onMessage: WecomInboundListener): void {
		this.client.on("message", (frame: WsFrame) => {
			const b = (frame.body ?? {}) as InboundBody;
			const chatId = inboundChatId(b);
			if (!chatId) return; // 连聊天维度都取不到的帧（异常/事件帧）无法路由，丢弃
			// CU-1 #2：msgId 排重——SDK 重投/断线重放直接 ack 丢弃（不回复、不进会话，杜绝重复回复）
			if (this.dedupe.seen(inboundMsgId(b, chatId))) return;
			const isGroup = b.chattype === "group";
			// CU-1 #4：非文本消息不再静默丢弃——回提示，但同一 chat 短时间只提醒一次（防轰炸）
			if (b.msgtype !== "text") {
				if (this.nudge.should(chatId)) void this.client.replyStream(frame, generateReqId("r"), "暂不支持该消息类型（当前仅支持文本）", true).catch(() => {});
				return;
			}
			let text: string = b.text?.content ?? "";
			if (isGroup) text = text.replace(/^@\S+\s*/, "");
			if (!text.trim()) return;
			onMessage(this.cfg, chatId, text, async (payload: ReplyPayload) => {
				if (typeof payload !== "string" && payload?.file) {
					await this.replyFile(frame, payload.file);
					return;
				}
				await this.client.replyStream(frame, generateReqId("r"), payload as string, true);
			}, { group: isGroup });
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
export function connectAll(wfRoot: string, wsFile: string, onMessage: WecomInboundListener): number {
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
