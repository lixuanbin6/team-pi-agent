// channels/types.ts — CU-2 #1：渠道适配器抽象（渠道无关的进站消息模型 + Adapter 接口）。
// 目标：企微专名不再穿透 handler/manager/路由/面板——接入钉钉/飞书只需新增一个 Adapter 实现 + 工厂分支。
// 对照 Wa-PiAgent channels/types.ts：InboundMessage 归一 + sendText/streamReply/pushMessage 可选降级的思路，
// 本仓库更简单：被动回复统一 replyText/replyFile（整段发送，流式属 CU-3），主动推送 pushMessage 可选（降级=不支持）。

/** 渠道类型联合：wecom 企微（首个实现）、mock 内存假渠道（测试/真机隔离验证用）。钉钉/飞书接入时扩展联合即可 */
export type ChannelType = "wecom" | "mock"; // 预留："dingtalk" | "feishu"

/** 连接状态四态：面板状态灯数据源（Adapter 状态回调 → manager 汇总 → GET /channels/status 轮询） */
export type ChannelStatus = "connected" | "connecting" | "error" | "disconnected";

/** 聊天维度：group 群聊（按群隔离）/ direct 私聊（按人隔离）。CU-1 会话映射的展示名 chatKind */
export type ChatKind = "group" | "direct";

/** 回复载荷：文本 或 文件（绝对路径；能否发送由各 Adapter 的文件策略校验） */
export type ReplyPayload = string | { file: string };

/** CU-3 #1：渠道流式回复句柄（replyStreamStart 创建；不支持流式的渠道返回 null 降级为整段回复）。
 * update 发送【累积全文】——企微 replyStream 同 streamId 全量替换，不是追加差量 */
export interface ChannelStreamHandle {
  /** 增量更新（节流由调用方控制：core/channels 的 500ms 节流循环） */
  update(fullText: string): Promise<void>;
  /** 终态收尾。被动通道超窗/失败时实现内自动落主动推送兑底（CU-2 #4 语义），返回实际送达通道 */
  finish(finalText: string): Promise<{ via: "passive" | "push" | "failed"; error?: string }>;
}

/** 渠道无关的进站消息：各适配器把平台帧归一成它——handler 不再读任何企微字段 */
export interface InboundMessage {
  /** 平台消息唯一 id（排重用；无原生 id 时适配器用内容哈希兜底） */
  msgId: string;
  /** 会话标识：群聊=群 chatid，私聊=发送者 userid（CU-1 会话映射键的聊天维度） */
  chatId: string;
  chatKind: ChatKind;
  /** 发送者 userid */
  userId: string;
  /** 会话隔离维度（会话键、队列、会话页分组用它）：群聊=群 chatid@发送者 userid，私聊=发送者 userid。发送目标仍用 chatId。缺省回落到 chatId */
  threadId?: string;
  /** 归一后的文本（群聊 @提及 已由适配器剥离；非文本消息适配器自行提示，不进此模型） */
  text: string;
  /** CU-3 #3：图片消息（适配器已下载解密；data=纯 base64 无前缀，path=落盘路径，落盘失败为 null）。无图消息缺省 */
  image?: { data: string; mimeType: string; path: string | null };
  /** 平台原始帧（企微=WsFrame，被动回复的 req_id 从这里取；适配器自定义形状，handler 不解读） */
  raw: unknown;
}

/** 频道配置（workspace.json channels[] 一条的内存形态）。secret 是 resolveChannelSecret 解析后的真实值，仅内存——盘上允许只存 secretEnv 引用 */
export interface ChannelConfig {
  type: ChannelType;
  /** 频道名（显示用；同一 manager 实例内唯一，是 delta 重连与状态表的键） */
  name: string;
  /** 消息路由到的角色（固定机器人干固定的活） */
  role: string;
  enabled?: boolean;
  // wecom 专有字段（其它渠道接入时各自扩展；宽松可选，工厂按 type 分发）
  botId?: string;
  secret?: string;
  secretEnv?: string;
  wsUrl?: string;
}

/** 渠道适配器接口：飞书/钉钉等后续渠道各实现一个（钉钉/飞书不需要现在实现，接口已预留） */
export interface ChannelAdapter {
  /** 本频道的配置（handler 需要 role/name/type 都从这里读，manager 的 delta 比对也用它） */
  readonly config: ChannelConfig;
  readonly type: ChannelType;
  readonly name: string;
  /** 建立连接。实现应在过程中经 onStatus 回调回报 connected/connecting/error */
  connect(): void | Promise<void>;
  /** 断开连接（不抛异常：断一半的连接 disconnect 也要安静落地） */
  disconnect(): void | Promise<void>;
  /** 注册进站消息回调（归一 InboundMessage；connect 前注册，manager 负责绑定 handler） */
  onMessage(cb: (msg: InboundMessage) => void | Promise<void>): void;
  /** 注册状态回调（四态；同一状态可重复上报，manager 以最后一次为准） */
  onStatus(cb: (status: ChannelStatus, detail?: string) => void): void;
  /** 被动回复文本（走进站消息的应答通道：企微=replyStream 带 req_id，有时效窗） */
  replyText(msg: InboundMessage, text: string): Promise<void>;
  /** 被动回复文件（绝对路径；能否发送由各 Adapter 的文件策略校验，拒绝也要回复说明而非静默） */
  replyFile(msg: InboundMessage, filePath: string): Promise<void>;
  /** 主动推送文本到指定会话（定时任务/测试发送用；chatId=群 id 或用户 id，走平台主动发送通道，无时效窗）。
   *  频道不支持主动推送时可抛错降级（test-send 路由会如实回错误） */
  pushMessage(chatId: string, text: string): Promise<void>;
  /** 主动推送文件（可选降级：不实现 = 该渠道不支持主动发文件） */
  pushFile?(chatId: string, filePath: string): Promise<void>;
  /** CU-3 #1：开启一次增量流式回复（可选降级：不实现或返回 null = 整段回复模式）。
   * 每次 handler 回合调用一次；调用方负责节流（500ms）与 finish 收尾 */
  replyStreamStart?(msg: InboundMessage): ChannelStreamHandle | null;
}

/** 消息处理器：manager 把 Adapter 与归一消息交给它（core/channels 的 makeChannelHandler 是唯一生产实现） */
export type ChannelMessageHandler = (adapter: ChannelAdapter, msg: InboundMessage) => Promise<void>;
