// channel-line.ts — 频道会话换线判定（纯函数，CC-1）
//
// 为什么：频道会话的线是长寿命的（同一个任务的持续对话会一直复用同一条线），何时换线不能依赖内存状态——
// 进程重启、内核换宿后判定必须可复现，所以判定依据只认落盘的瘦历史（msgs 的落盘时间 / 条数 / 估算 token）。
// 本模块的换线判定只做纯判定，不读盘、不落盘、不发消息；频道消息处理器把瘦历史喂进来拿结论。
// CC-1b 的交接前缀另有两个入口：buildCarryOverPrefix（纯函数，上一线消息由调用方喂入）、
// carryOverPrefixFor（读盘：判定当前线是否要带前缀，要则顺手读上一线历史摘录）。
//
// 判定规则（比较一律用严格不等号，恰好等于不换）：
//  - lastMsgAt 为 null（空线：首次对话、刚被 /new 或角色变更开出）→ 一律不换；
//  - now - lastMsgAt > ttlMs → "ttl"（空闲超时，任务自然结束）；
//  - msgCount > maxMsgs || estTokens > maxTokens → "budget"（单线预算超限，防止长任务把一条线撑爆上下文）。
import { estimateContextTokensCjk } from "./auto-compact";
import { readHistFile, histFile, curSeq, loadHist, type HistMsg } from "./history";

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

// ---------- 交接前缀（CC-1b）：自动换线后，把上一条线的最近问答原文摘给新线的模型 ----------
// 为什么只摘最近几组问答：上一线可能有几十轮，整份带过去既超单线预算又稀释重点；接续任务只需要
// 「刚做到哪、最新口径是什么」。进度播报（两轮之间的 assistant）、系统注入（system）、计划卡（plan）
// 都不是结论原文，一律不取；没有回答的问题也不带（没有可接续的结论）。

/** 交接前缀：从上一线消息摘最近几组问答原文（默认 3 组，问答各截开头 2000 字）。
 *  配对从末尾往前走：第一条 assistant 文本 = 该轮最终回答，再往前第一条 user 文本 = 该轮问题；
 *  回答与问题之间（进度播报）及其外的 system/plan 一律跳过；一组也配不出（空历史/只有没回答的问题）→ 空串。
 *  输出按时间正序，末尾留空行接本条消息。 */
/** 码点安全截断（2026-12-19 审查 B）：按 UTF-16 code unit 截到 maxChars；若末位是高代理（emoji 等
 *  增补平面字符恰好横跨截断点）回退一位，避免产出孤代理串（发模型 API 可能被拒）；text 缺失按空串。 */
const sliceCodePoints = (text: string | undefined, maxChars: number): string => {
	const cut = (text ?? "").slice(0, maxChars);
	const last = cut.charCodeAt(cut.length - 1);
	return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
};
export function buildCarryOverPrefix(prevMsgs: HistMsg[], opts?: { pairs?: number; maxAnswerChars?: number }): string {
	const maxPairs = opts?.pairs ?? 3;
	const maxChars = opts?.maxAnswerChars ?? 2000;
	const msgs = prevMsgs ?? [];
	const pairs: { q: string; a: string }[] = [];
	let i = msgs.length - 1;
	while (i >= 0 && pairs.length < maxPairs) {
		while (i >= 0 && msgs[i].who !== "assistant") i--; // system / plan / user 不当回答
		if (i < 0) break;
		const a = sliceCodePoints(msgs[i].text, maxChars);
		i--;
		while (i >= 0 && msgs[i].who !== "user") i--; // 回答与问题之间的 assistant（进度播报）跳过
		if (i < 0) break;
		pairs.unshift({ q: sliceCodePoints(msgs[i].text, maxChars), a }); // unshift：末尾往前配对，输出按时间正序
		i--;
	}
	if (!pairs.length) return "";
	const body = pairs.flatMap((p) => [`[问] ${p.q}`, `[答] ${p.a}`]);
	return `${[
		"<previous-task>",
		`以下是上一个任务（同一会话上一条对话线）的最后 ${pairs.length} 组问答原文，仅供接续理解；与本条消息无关的内容不要主动提起：`,
		...body,
		"</previous-task>",
	].join("\n")}\n\n`;
}

/** 当前线是否需要交接前缀：本线由自动换线开启（carryFrom 已记）且还没有用户消息（首条消息只带一次）。
 *  手动 /new、角色配置变更开出的线没有 carryFrom，自然不带；当前线历史读不到/读坏了 → 空串（不阻断消息）。 */
export function carryOverPrefixFor(key: string): string {
	let hf: { carryFrom?: number; msgs: HistMsg[] };
	try { hf = readHistFile(histFile(key, curSeq(key))); }
	catch { return ""; }
	if (hf.carryFrom === undefined) return "";
	if (hf.msgs.some((m) => m.who === "user")) return "";
	return buildCarryOverPrefix(loadHist(key, hf.carryFrom));
}
