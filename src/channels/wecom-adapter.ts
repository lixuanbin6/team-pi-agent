// channels/wecom-adapter.ts — CU-2 #1：企微 ChannelAdapter 实现（原 channel-wecom.ts 的 WecomChannel 逻辑下放）。
// 边界不变：不动 @wecom/aibot-node-sdk 包；进站帧在适配器内归一为 InboundMessage（排重/非文本提示/群 @剥离
// 全在这里做完，handler 与 manager 不再读任何企微字段）；secret 支持 secretEnv 引用（H8）。
// CU-3：图片消息接收（downloadFile 解密下载 → 魔数嗅探 → 落盘附件）+ 增量流式回复（replyStreamStart）。
import { WSClient, generateReqId, type WsFrame } from "@wecom/aibot-node-sdk";
import { readFileSync } from "node:fs";
import { checkSendableFile } from "../wecom-file-policy";
import { createDeduper, createNudger, inboundChatId, inboundMsgId, inboundThreadId, extractImage, extractMixedText, type InboundBody } from "../wecom-inbound";
import { saveImageAttachment } from "../core/ticket-queue";
import { PASSIVE_WINDOW_MS } from "./reply-stream";
import type { ChannelAdapter, ChannelConfig, ChannelStatus, ChannelStreamHandle, InboundMessage } from "./types";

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
  /** CU-3 #3：媒体下载 + AES 解密（SDK 原生通道；aesKey 取消息体 image.aeskey） */
  downloadFile(url: string, aesKey?: string): Promise<{ buffer: Buffer; filename?: string }>;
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
  // ===== 掉线告知（2026-12-17 锁屏断连核实后加固）=====
  // 断连窗口内企微不补推消息（SDK 无拉取 API）——静默丢失最伤人。重连成功后按掉线时长
  // 主动推送一条「掉线了，请重发」。阈值 10s（夜间心跳循环断连窗口中位仅 1.1s，天然不触发）+
  // 30 分钟节流（防反复长掉线刷屏）。msgId/时长语义见 notifyReconnect。
  private lastChatId: string | null = null; // 最近一条入站消息的会话（提示发回这里）
  private disconnectedAt: number | null = null; // 首次断连时刻（reconnecting 循环中不覆盖）
  private lastNotifyAt = 0;
  private static readonly RECONNECT_NOTIFY_MIN_MS = Number(process.env.TEAM_PI_RECONNECT_NOTIFY_MS ?? 10_000);
  private static readonly RECONNECT_NOTIFY_THROTTLE_MS = 30 * 60_000;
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
      this.client.on("connected", () => { this.setStatus("connected"); void this.notifyReconnect(); });
      this.client.on("authenticated", () => { this.setStatus("connected"); void this.notifyReconnect(); });
      this.client.on("disconnected", (reason: string) => {
        if (this.disconnectedAt === null) this.disconnectedAt = Date.now(); // 循环断连记首次
        this.setStatus("disconnected", reason ? String(reason).slice(0, 200) : undefined);
      });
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
    // CU-3 #3：图片消息（image / mixed 图文混排）不再拒收——解密下载落盘后进模型（对齐 Web 端粘贴图双通道）。
    // 下载失败按 CU-1 #4 语义限频提示（不静默）。语音/文件/视频仍走「暂不支持」（接各通道时逐个开放）。
    if (b.msgtype !== "text") {
      const img = extractImage(b);
      if (!img) {
        if (this.nudge.should(chatId)) void this.client.replyStream(frame, generateReqId("r"), "暂不支持该消息类型（当前支持文本与图片）", true).catch(() => {});
        return;
      }
      let text: string = b.msgtype === "mixed" ? extractMixedText(b) : "";
      if (chatKind === "group") text = text.replace(/^@\S+\s*/, "");
      try {
        const { buffer } = await this.client.downloadFile(img.url, img.aeskey);
        const path = saveImageAttachment(buffer);
        this.lastChatId = chatId;
        await cb({ msgId, chatId, chatKind, userId: String(b.from?.userid ?? ""), threadId: inboundThreadId(b), text, image: { data: buffer.toString("base64"), mimeType: path ? (path.endsWith(".png") ? "image/png" : path.endsWith(".gif") ? "image/gif" : path.endsWith(".webp") ? "image/webp" : "image/jpeg") : "image/png", path }, raw: frame });
      } catch (e: any) {
        if (this.nudge.should(chatId)) void this.client.replyStream(frame, generateReqId("r"), `图片接收失败：${String(e?.message ?? e).slice(0, 120)}`, true).catch(() => {});
      }
      return;
    }
    let text: string = b.text?.content ?? "";
    if (chatKind === "group") text = text.replace(/^@\S+\s*/, "");
    if (!text.trim()) return;
    this.lastChatId = chatId; // 掉线提示的回送目标 = 最近与你对话的会话
    await cb({ msgId, chatId, chatKind, userId: String(b.from?.userid ?? ""), threadId: inboundThreadId(b), text, raw: frame });
  }

  /** 重连成功后的掉线告知（阈值+节流见字段注释）。通知失败静默——提示本身不能变成新的故障面。 */
  private async notifyReconnect(): Promise<void> {
    const down = this.disconnectedAt;
    this.disconnectedAt = null;
    if (down === null || !this.lastChatId) return;
    const secs = Math.round((Date.now() - down) / 1000);
    if (secs < WecomAdapter.RECONNECT_NOTIFY_MIN_MS / 1000) return; // 短窗口（心跳循环）不打扰
    if (Date.now() - this.lastNotifyAt < WecomAdapter.RECONNECT_NOTIFY_THROTTLE_MS) return; // 反复长掉线节流
    this.lastNotifyAt = Date.now();
    const dur = secs >= 90 ? `约 ${Math.round(secs / 60)} 分钟` : `${secs} 秒`;
    try {
      await this.pushMessage(this.lastChatId, `⚠ 刚才掉线${dur}（锁屏休眠/网络波动），期间发我的消息收不到，重要的话请重发一遍。`);
    } catch { /* 主动通道失败：连接已恢复，用户下一条消息会自然继续 */ }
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
      // 模型误附📎行（非 .md/路径不合规）：不向终端用户暴露内部策略——正文才是主交付物，附件只是附带。
      // 拒绝原因记日志供运维排查（角色卡已有「默认不发文件」纪律，此处是兵底）。
      console.warn(`[wecom-adapter] 📎 附件被策略拒绝（用户侧静默）：${filePath} → ${resolved.reason}`);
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

  // CU-3 #1：增量流式回复句柄——同 streamId 全量替换（企微流式协议），节流由调用方（core/channels）控制。
  // finish 时的超窗兑底：距消息接收超过 PASSIVE_WINDOW_MS 或被动发送失败 → 主动 sendMessage（CU-2 #4 语义的完整实现）。
  replyStreamStart(msg: InboundMessage): ChannelStreamHandle | null {
    if (!msg.chatId) return null; // 无聊天维度的消息没有主动通道兑底，不开启流式（finish 兑底无处可发）
    const frame = msg.raw;
    const streamId = generateReqId("s");
    const startedAt = Date.now();
    let broken = false; // 被动通道已失败（超窗/异常）：停发增量，finish 直走主动
    const sendPassive = async (text: string, finish: boolean): Promise<void> => {
      if (broken) throw new Error("passive broken");
      if (!finish && Date.now() - startedAt > PASSIVE_WINDOW_MS) { broken = true; throw new Error("passive window expired"); }
      await this.client.replyStream(frame, streamId, text, finish);
    };
    return {
      update: async (fullText: string) => {
        if (!fullText) return;
        try { await sendPassive(fullText, false); } catch { broken = true; } // 增量失败静默：finish 统一兑底
      },
      finish: async (finalText: string): Promise<{ via: "passive" | "push" | "failed"; error?: string }> => {
        const full = finalText || "（完成）";
        try { await sendPassive(full, true); return { via: "passive" }; }
        catch {}
        try { await this.pushMessage(msg.chatId, full); return { via: "push", error: "被动超窗/失败，改主动通道" }; }
        catch (e: any) { return { via: "failed", error: String(e?.message ?? e) }; }
      },
    };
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
