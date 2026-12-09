// channels/wecom-adapter.ts — CU-2 #1：企微 ChannelAdapter 实现（原 channel-wecom.ts 的 WecomChannel 逻辑下放）。
// 边界不变：不动 @wecom/aibot-node-sdk 包；进站帧在适配器内归一为 InboundMessage（排重/非文本提示/群 @剥离
// 全在这里做完，handler 与 manager 不再读任何企微字段）；secret 支持 secretEnv 引用（H8）。
import { WSClient, generateReqId, type WsFrame } from "@wecom/aibot-node-sdk";
import { readFileSync } from "node:fs";
import { checkSendableFile } from "../wecom-file-policy";
import { createDeduper, createNudger, inboundChatId, inboundMsgId, type InboundBody } from "../wecom-inbound";
import type { ChannelAdapter, ChannelConfig, ChannelStatus, InboundMessage } from "./types";

// WSClient 用到的最小面（测试/隔离环境注入 fake 用；不改 SDK 包本身）。
// CU-2：加宽了生命周期事件（connected/authenticated/disconnected/reconnecting/error）——状态灯四态的数据源。
export interface WecomClientLike {
  on(event: "message", cb: (frame: WsFrame) => void): unknown;
  on(event: "connected" | "authenticated", cb: () => void): unknown;
  on(event: "disconnected", cb: (reason: string) => void): unknown;
  on(event: "reconnecting", cb: (attempt: number) => void): unknown;
  on(event: "error", cb: (error: Error) => void): unknown;
  connect(): unknown;
  disconnect(): void;
  replyStream(headers: unknown, streamId: string, content: string, finish?: boolean): Promise<unknown>;
  reply(headers: unknown, body: unknown, cmd?: string): Promise<unknown>;
  replyMedia(frame: unknown, msgtype: string, mediaId: string): Promise<unknown>;
  sendMessage(chatId: string, body: unknown): Promise<unknown>;
  sendMediaMessage(chatId: string, msgtype: string, mediaId: string): Promise<unknown>;
  uploadMedia(buf: Buffer, opts: { type: string; filename: string }): Promise<unknown>;
}
// 工厂可替换：集成测试与真机隔离验证用 fake client，全链路不连真企微。
const defaultClientFactory = (cfg: ChannelConfig): WecomClientLike => new WSClient({ botId: String(cfg.botId), secret: String(cfg.secret), maxReconnectAttempts: -1 }) as unknown as WecomClientLike;
let clientFactory: (cfg: ChannelConfig) => WecomClientLike = defaultClientFactory;
export function setWecomClientFactory(f?: (cfg: ChannelConfig) => WecomClientLike): void { clientFactory = f ?? defaultClientFactory; }

export class WecomAdapter implements ChannelAdapter {
  readonly type = "wecom" as const;
  get name(): string { return this.config.name; }
  private client: WecomClientLike;
  // CU-1 #2/#4：msgId 排重表（近 200 条/10 分钟）与非文本提示限频器（同 chat 60s 一次），实例级生命周期随连接
  private dedupe = createDeduper();
  private nudge = createNudger();
  private msgCb: ((msg: InboundMessage) => void | Promise<void>) | null = null;
  private statusCb: ((status: ChannelStatus, detail?: string) => void) | null = null;
  // 文件回复允许的根目录：频道会话不属于任何工单，根 = 频道所属工作区的 repo。为空 = 禁发一切文件（fail-closed）。
  constructor(public readonly config: ChannelConfig, private allowedRoots: string[] = [], client?: WecomClientLike) {
    this.client = client ?? clientFactory(config);
  }

  onMessage(cb: (msg: InboundMessage) => void | Promise<void>): void { this.msgCb = cb; }
  onStatus(cb: (status: ChannelStatus, detail?: string) => void): void { this.statusCb = cb; }

  connect(): void {
    this.setStatus("connecting");
    try {
      this.client.on("message", (frame: WsFrame) => { void this.handleFrame(frame); });
      // 生命周期 → 四态映射（SDK 事件，见 @wecom/aibot-node-sdk WSClientEventMap）
      this.client.on("connected", () => this.setStatus("connected"));
      this.client.on("authenticated", () => this.setStatus("connected"));
      this.client.on("disconnected", (reason: string) => this.setStatus("disconnected", reason ? String(reason).slice(0, 200) : undefined));
      this.client.on("reconnecting", (attempt: number) => this.setStatus("connecting", `重连中(#${attempt})`));
      this.client.on("error", (e: Error) => this.setStatus("error", e?.message?.slice(0, 200)));
      this.client.connect();
    } catch (e: any) {
      this.setStatus("error", e?.message?.slice(0, 200));
      throw e;
    }
  }

  disconnect(): void {
    try { this.client.disconnect(); } catch {} // 断一半的连接 disconnect 也要安静落地
    this.setStatus("disconnected");
  }

  // 进站帧 → 归一 InboundMessage。排重/非文本提示/聊天维度提取全部在此完成——出这条线的消息已可直接进会话。
  private async handleFrame(frame: WsFrame): Promise<void> {
    const cb = this.msgCb;
    if (!cb) return;
    const b = (frame.body ?? {}) as InboundBody;
    const chatId = inboundChatId(b);
    if (!chatId) return; // 连聊天维度都取不到的帧（异常/事件帧）无法路由，丢弃
    // CU-1 #2：msgId 排重——SDK 重投/断线重放直接 ack 丢弃（不回复、不进会话，杜绝重复回复）
    const msgId = inboundMsgId(b, chatId);
    if (this.dedupe.seen(msgId)) return;
    const chatKind = b.chattype === "group" ? "group" : "direct";
    // CU-1 #4：非文本消息不再静默丢弃——回提示，但同一 chat 短时间只提醒一次（防轰炸）
    if (b.msgtype !== "text") {
      if (this.nudge.should(chatId)) void this.client.replyStream(frame, generateReqId("r"), "暂不支持该消息类型（当前仅支持文本）", true).catch(() => {});
      return;
    }
    let text: string = b.text?.content ?? "";
    if (chatKind === "group") text = text.replace(/^@\S+\s*/, "");
    if (!text.trim()) return;
    await cb({ msgId, chatId, chatKind, userId: String(b.from?.userid ?? ""), text, raw: frame });
  }

  // 被动回复文本：replyStream 带 frame 的 req_id（有时效窗；超窗兜底走 pushMessage，属 CU-2 #4/后续任务）
  async replyText(msg: InboundMessage, text: string): Promise<void> {
    await this.client.replyStream(msg.raw, generateReqId("r"), text, true);
  }

  // ponytail: 文件回复——uploadMedia 拿 media_id 后 replyMedia 回文件消息；仅放行 docs/ 下 .md 文件（防诱导发任意文件）
  async replyFile(msg: InboundMessage, filePath: string): Promise<void> {
    const frame = msg.raw;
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

  // 主动推送（定时任务通知/频道页测试发送）：chatId = 单聊 userid 或群 chatid，走主动通道无时效窗
  async pushMessage(chatId: string, text: string): Promise<void> {
    await this.client.sendMessage(chatId, { msgtype: "markdown", markdown: { content: text } });
  }

  // 主动推送文件（可选降级能力的参考实现）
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

  private setStatus(status: ChannelStatus, detail?: string): void {
    this.statusCb?.(status, detail);
  }
}
