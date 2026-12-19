// channel-line.ts — 频道会话换线判定（纯函数，CC-1）
//
// 为什么：频道会话的线是长寿命的（同一个任务的持续对话会一直复用同一条线），何时换线不能依赖内存状态——
// 进程重启、内核换宿后判定必须可复现，所以判定依据只认落盘的瘦历史（msgs 的落盘时间 / 条数 / 估算 token）。
// 本模块只做纯判定，不读盘、不落盘、不发消息；频道消息处理器（后续任务）把瘦历史喂进来拿结论。
//
// 判定规则（比较一律用严格不等号，恰好等于不换）：
//  - lastMsgAt 为 null（空线：首次对话、刚被 /new 或角色变更开出）→ 一律不换；
//  - now - lastMsgAt > ttlMs → "ttl"（空闲超时，任务自然结束）；
//  - msgCount > maxMsgs || estTokens > maxTokens → "budget"（单线预算超限，防止长任务把一条线撑爆上下文）。
import { estimateContextTokensCjk } from "./auto-compact";
import type { HistMsg } from "./history";

/** 换线判定配置：空闲 TTL / 单线消息数上限 / 单线估算 token 上限 */
export interface ChannelLineConfig { ttlMs: number; maxMsgs: number; maxTokens: number }

const DEFAULT_CFG: ChannelLineConfig = { ttlMs: 1_800_000, maxMsgs: 60, maxTokens: 60_000 };

// 单个 env 数值：缺失 / NaN / ≤0 都算非法，回退默认值
const numFromEnv = (name: string, fallback: number): number => {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	const n = Number(raw);
	return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** 换线配置：env 覆盖默认值；每次调用重新读 env（不在模块加载期固化，测试与运行时可热改） */
export function channelLineConfig(): ChannelLineConfig {
	return {
		ttlMs: numFromEnv("CHANNEL_TASK_TTL_MS", DEFAULT_CFG.ttlMs),
		maxMsgs: numFromEnv("CHANNEL_TASK_MAX_MSGS", DEFAULT_CFG.maxMsgs),
		maxTokens: numFromEnv("CHANNEL_TASK_MAX_TOKENS", DEFAULT_CFG.maxTokens),
	};
}

/** 换线判定：见文件头规则。cfg 可注入（缺省现读 env），便于调用方复用一次配置 */
export function shouldRotateChannelLine(
	input: { lastMsgAt: number | null; msgCount: number; estTokens: number; now: number; cfg?: ChannelLineConfig },
): "ttl" | "budget" | null {
	if (input.lastMsgAt === null) return null;
	const cfg = input.cfg ?? channelLineConfig();
	if (input.now - input.lastMsgAt > cfg.ttlMs) return "ttl";
	if (input.msgCount > cfg.maxMsgs || input.estTokens > cfg.maxTokens) return "budget";
	return null;
}

/** 瘦历史最后一条消息的落盘时间（ISO → 毫秒）；无消息或时间解析不了 → null */
export function lastMsgAtOf(msgs: HistMsg[]): number | null {
	const last = msgs?.[msgs.length - 1];
	if (!last?.at) return null;
	const ts = Date.parse(last.at);
	return Number.isNaN(ts) ? null : ts;
}

/** 瘦历史 token 估算：映射成会话消息形状后交给 auto-compact 的 estimateContextTokensCjk。
 *  assistant 消息按会话 assistant 形状（content 块数组），其余（who 为 user/system/plan）一律按纯文本计入——保守上界。 */
export function estimateHistTokens(msgs: HistMsg[]): number {
	const mapped = (msgs ?? []).map((m) =>
		m.who === "assistant"
			? { role: "assistant", content: [{ type: "text", text: m.text }] }
			: { role: "user", content: m.text },
	);
	return estimateContextTokensCjk(mapped);
}
