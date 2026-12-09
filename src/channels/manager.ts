// channels/manager.ts — CU-2 #1/#3：频道实例注册表 + 保存改 delta 重连。
// 此前 connectAll 保存一条配置就 disconnectAll + 全量重连（全体频道闪断）；现在按「配置指纹」对比新旧：
//   新增/变更的频道重连，未变的保持连接（同一 Adapter 实例原封不动），删除/关停的断开。
// 验收（mock Adapter 可断言）：改 A 频道配置时 B 频道连接不断。
// 状态回调四态在这里汇聚（Adapter.onStatus → statuses 表 → GET /channels/status 轮询下发面板状态灯）。
import { loadChannelConfigs, allowedRootsFor } from "./config";
import { MockAdapter } from "./mock-adapter";
import { WecomAdapter } from "./wecom-adapter";
import type { ChannelAdapter, ChannelConfig, ChannelMessageHandler, ChannelStatus } from "./types";

export interface ReconcileResult {
  /** 本次新连（新增 + 变更重连）的频道名 */
  connected: string[];
  /** 配置未变、连接原样保持的频道名 */
  kept: string[];
  /** 本次断开（删除/关停/改名视为删+增）的频道名 */
  disconnected: string[];
}

export interface ChannelStatusInfo { status: ChannelStatus; detail?: string; at: string }

const active = new Map<string, ChannelAdapter>();
const statuses = new Map<string, ChannelStatusInfo>();

// 工厂：按 type 分发。钉钉/飞书接入 = 各加一个 case + 一个 Adapter 实现，其余零改动（抽象到位的验证点）。
export function createAdapter(cfg: ChannelConfig, roots: string[]): ChannelAdapter {
  switch (cfg.type) {
    case "wecom": return new WecomAdapter(cfg, roots);
    case "mock": return new MockAdapter(cfg);
    default: throw new Error(`未支持的频道类型 ${cfg.type}`);
  }
}

// 配置指纹：delta 重连的「变了没有」判定。secret 用解析后的真实值参与比对——env 指向的值变了/换了明文
// 都会触发重连；masked 回显原样保存则指纹不变、连接保持。
const fingerprint = (c: ChannelConfig): string =>
  JSON.stringify([c.type, c.name, c.role, c.enabled !== false, c.botId ?? "", c.secretEnv ?? "", c.wsUrl ?? "", c.secret ?? ""]);

/** 纯函数：对比新旧配置 → keep（原样保持）/ connect（新建或重建）/ disconnect（断开移除）。单测直接覆盖 */
export function planReconcile(existing: Map<string, ChannelConfig>, next: ChannelConfig[]): { keep: string[]; connect: ChannelConfig[]; disconnect: string[] } {
  const keep: string[] = [];
  const connect: ChannelConfig[] = [];
  const seen = new Set<string>();
  for (const cfg of next) {
    if (seen.has(cfg.name)) continue; // 同名去重：先到先得（与旧 connectAll 行为一致）
    seen.add(cfg.name);
    const prev = existing.get(cfg.name);
    if (prev && fingerprint(prev) === fingerprint(cfg)) keep.push(cfg.name);
    else connect.push(cfg);
  }
  const disconnect: string[] = [];
  for (const name of existing.keys()) if (!seen.has(name)) disconnect.push(name);
  return { keep, connect, disconnect };
}

/** 对 plan 落地：断开的先断、连的再连；keep 的 Adapter 实例原封不动（连接不断的核心保证） */
export function reconcileChannels(nextConfigs: ChannelConfig[], handler: ChannelMessageHandler, roots: string[]): ReconcileResult {
  const next = nextConfigs.filter((c) => c.enabled !== false); // 关停频道不连接（生产路径 loadChannelConfigs 已滤，这里防御性再滤一道）
  const existing = new Map<string, ChannelConfig>();
  for (const [name, ad] of active) existing.set(name, ad.config);
  const plan = planReconcile(existing, next);
  for (const name of plan.disconnect) {
    const ad = active.get(name)!;
    try { ad.disconnect(); } catch {}
    active.delete(name);
    statuses.delete(name);
  }
  const now = () => new Date().toISOString();
  const connectedNow: string[] = [];
  for (const cfg of plan.connect) {
    const prev = active.get(cfg.name);
    if (prev) { try { prev.disconnect(); } catch {} statuses.delete(cfg.name); } // 变更重连：先断旧实例（防连接泄漏），再连新
    let ad: ChannelAdapter;
    try { ad = createAdapter(cfg, roots); }
    catch (e: any) { statuses.set(cfg.name, { status: "error", detail: `创建适配器失败：${e?.message ?? e}`.slice(0, 200), at: now() }); continue; }
    ad.onMessage((msg) => { void Promise.resolve(handler(ad, msg)).catch((e) => console.error(`[channel:${cfg.name}] 消息处理失败:`, e?.message ?? e)); });
    ad.onStatus((status, detail) => { statuses.set(cfg.name, { status, detail, at: now() }); });
    active.set(cfg.name, ad);
    statuses.set(cfg.name, { status: "connecting", at: now() });
    try { ad.connect(); } catch { /* Adapter 已自报 error 态；这里不再上抛阻断其它频道 */ }
    connectedNow.push(cfg.name);
  }
  return { connected: connectedNow, kept: plan.keep, disconnected: plan.disconnect };
}

/** 读 wsFile 配置并 reconcile——startChannels 与保存路由共用这一个入口（行为一致性，B4 的延续） */
export function reconcileFromWsFile(wfRoot: string, wsFile: string, handler: ChannelMessageHandler): ReconcileResult {
  return reconcileChannels(loadChannelConfigs(wsFile), handler, allowedRootsFor(wfRoot, wsFile));
}

/** 状态灯数据源：{ 频道名: { status, detail?, at } }（GET /channels/status 轮询下发） */
export function channelStatuses(): Record<string, ChannelStatusInfo> {
  return Object.fromEntries(statuses);
}

export function adapterOf(name: string): ChannelAdapter | undefined { return active.get(name); }

/** 主动推送路由（频道页测试发送 / 未来定时任务 @频道）：不在线/不存在的频道抛错，由路由层转 400 */
export async function pushToChannel(name: string, chatId: string, text: string): Promise<void> {
  const ad = active.get(name);
  if (!ad) throw new Error(`频道 ${name} 未连接（或不存在）`);
  await ad.pushMessage(chatId, text);
}

export function disconnectAllChannels(): void {
  for (const ad of active.values()) { try { ad.disconnect(); } catch {} }
  active.clear();
  statuses.clear();
}

/** 测试用：清空注册表（隔离环境间互不残留） */
export function resetChannelsForTest(): void { disconnectAllChannels(); }
