// channels/mock-adapter.ts — CU-2 #1：内存假渠道（ChannelAdapter 参考实现 + 单测/真机隔离验证用）。
// 不进真实网络：connect 即 connected、出站全记 outbox、emitInbound 供测试驱动进站链路。
// 真机隔离验证（自验④）：workspace.json channels[] 里配 type:"mock" 的频道即可在真实内核上验证
// delta 重连 / 状态灯数据 / 测试发送，不碰真企微（对齐 WaPi WA_PI_CHANNELS_MOCK 思路，但走配置而非环境变量）。
import type { ChannelAdapter, ChannelConfig, ChannelStatus, ChannelStreamHandle, InboundMessage } from "./types";

export class MockAdapter implements ChannelAdapter {
  readonly type = "mock" as const;
  get name(): string { return this.config.name; }
  status: ChannelStatus = "disconnected";
  /** 出站记录：被动回复 { replyFrame: msg.raw, text, chatId }；主动推送 { chatId, text, replyFrame: null } */
  outbox: { replyFrame: unknown; text: string; chatId?: string; push?: boolean }[] = [];
  /** CU-3 #1：流式记录（replyStreamStart 的增量/终态帧；stream: true，finish 标记终态） */
  streamFrames: { text: string; finish: boolean; chatId?: string }[] = [];
  /** 文件回复/推送记录（replyFile / pushFile） */
  files: { path: string; chatId?: string; push?: boolean }[] = [];
  connectCount = 0;
  disconnectCount = 0;
  /** 置 true 时 connect 直接进 error（状态灯 error 态测试用） */
  failConnect = false;
  private msgCb: ((msg: InboundMessage) => void | Promise<void>) | null = null;
  private statusCb: ((status: ChannelStatus, detail?: string) => void) | null = null;

  constructor(public readonly config: ChannelConfig) {}

  connect(): void {
    this.connectCount++;
    if (this.failConnect) { this.setStatus("error", "mock connect 失败（failConnect）"); return; }
    this.setStatus("connected");
  }
  disconnect(): void {
    this.disconnectCount++;
    this.setStatus("disconnected");
  }
  onMessage(cb: (msg: InboundMessage) => void | Promise<void>): void { this.msgCb = cb; }
  onStatus(cb: (status: ChannelStatus, detail?: string) => void): void { this.statusCb = cb; }

  async replyText(msg: InboundMessage, text: string): Promise<void> {
    this.outbox.push({ replyFrame: msg.raw, text, chatId: msg.chatId });
  }
  async replyFile(msg: InboundMessage, filePath: string): Promise<void> {
    this.files.push({ path: filePath, chatId: msg.chatId });
    await this.replyText(msg, `📎文件: ${filePath}`);
  }
  async pushMessage(chatId: string, text: string): Promise<void> {
    this.outbox.push({ replyFrame: null, text, chatId, push: true });
  }

  // CU-3 #1：mock 流式——全量记入 streamFrames（finish 标记终态）；streamBroken=true 模拟被动通道故障（finish 落 push）
  streamBroken = false;
  replyStreamStart(msg: InboundMessage): ChannelStreamHandle | null {
    return {
      update: async (fullText: string) => {
        if (this.streamBroken) throw new Error("mock stream broken");
        this.streamFrames.push({ text: fullText, finish: false, chatId: msg.chatId });
      },
      finish: async (finalText: string) => {
        if (!this.streamBroken) {
          this.streamFrames.push({ text: finalText, finish: true, chatId: msg.chatId });
          return { via: "passive" as const };
        }
        this.outbox.push({ replyFrame: null, text: finalText, chatId: msg.chatId, push: true });
        return { via: "push" as const, error: "mock stream broken，主动通道兑底" };
      },
    };
  }

  /** 测试/验证驱动：注入一条进站消息（走完整 onMessage 链路 → manager 绑定的 handler） */
  async emitInbound(msg: InboundMessage): Promise<void> {
    await this.msgCb?.(msg);
  }
  setStatus(status: ChannelStatus, detail?: string): void {
    this.status = status;
    this.statusCb?.(status, detail);
  }
}
