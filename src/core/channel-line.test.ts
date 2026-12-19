// channel-line.test.ts — 频道会话换线判定纯函数单测（CC-1）+ 交接前缀摘录（CC-1b）
// 用例取值与简报逐字一致：空闲超 TTL → "ttl"；消息数/估算 token 超预算 → "budget"；空线 → 不换。
import { describe, expect, test } from "bun:test";
import { channelLineConfig, shouldRotateChannelLine, lastMsgAtOf, estimateHistTokens, buildCarryOverPrefix } from "./channel-line";
import type { HistMsg } from "./history";

describe("channelLineConfig：env 覆盖与默认值", () => {
	test("默认：30 分钟 / 60 条 / 6 万 token；env 可覆盖", () => {
		const { ttlMs, maxMsgs, maxTokens } = channelLineConfig();
		expect([ttlMs, maxMsgs, maxTokens]).toEqual([1_800_000, 60, 60_000]);
		process.env.CHANNEL_TASK_TTL_MS = "1000"; process.env.CHANNEL_TASK_MAX_MSGS = "5"; process.env.CHANNEL_TASK_MAX_TOKENS = "700";
		expect(channelLineConfig()).toEqual({ ttlMs: 1000, maxMsgs: 5, maxTokens: 700 });
		delete process.env.CHANNEL_TASK_TTL_MS; delete process.env.CHANNEL_TASK_MAX_MSGS; delete process.env.CHANNEL_TASK_MAX_TOKENS;
	});
});
describe("shouldRotateChannelLine", () => {
	const now = Date.parse("2026-12-19T10:00:00.000Z");
	test("空闲超过 TTL → ttl；TTL 内 → 不换", () => {
		expect(shouldRotateChannelLine({ lastMsgAt: now - 1_800_001, msgCount: 1, estTokens: 1, now })).toBe("ttl");
		expect(shouldRotateChannelLine({ lastMsgAt: now - 1_799_999, msgCount: 1, estTokens: 1, now })).toBeNull();
	});
	test("消息数或估算 token 超预算 → budget", () => {
		expect(shouldRotateChannelLine({ lastMsgAt: now, msgCount: 61, estTokens: 1, now })).toBe("budget");
		expect(shouldRotateChannelLine({ lastMsgAt: now, msgCount: 1, estTokens: 60_001, now })).toBe("budget");
	});
	test("空线（没有消息时间）→ 不换：首次对话、刚被 /new 或角色变更开出的线都不换", () => {
		expect(shouldRotateChannelLine({ lastMsgAt: null, msgCount: 0, estTokens: 0, now })).toBeNull();
	});
});
describe("lastMsgAtOf / estimateHistTokens", () => {
	test("取最后一条消息的落盘时间；坏时间 → null", () => {
		expect(lastMsgAtOf([{ at: "2026-12-19T09:00:00.000Z", role: "user", who: "user", text: "x" }, { at: "2026-12-19T09:30:00.000Z", role: "prodlogbot", who: "assistant", text: "y" }])).toBe(Date.parse("2026-12-19T09:30:00.000Z"));
		expect(lastMsgAtOf([])).toBeNull();
		expect(lastMsgAtOf([{ at: "不是时间", role: "user", who: "user", text: "x" }])).toBeNull();
	});
	test("估算随文本增长：6000 个汉字 > 3000 token", () => {
		expect(estimateHistTokens([{ at: "", role: "user", who: "user", text: "汉".repeat(6000) }])).toBeGreaterThan(3000);
	});
});

describe("buildCarryOverPrefix", () => {
	const m = (who: string, text: string, at = "2026-12-19T09:00:00.000Z"): HistMsg => ({ at, role: "r", who, text });
	test("只取用户问题与该轮最终回答：跳过进度播报、系统注入、计划卡；最多 3 组，按时间正序", () => {
		const out = buildCarryOverPrefix([
			m("system", "📎 已注入工单身份"), m("user", "问题一"), m("assistant", "进度播报"), m("assistant", "最终回答一"),
			m("user", "问题二"), m("assistant", "最终回答二"), m("user", "问题三"), m("assistant", "最终回答三"),
			m("user", "问题四"), m("assistant", "最终回答四"),
		]);
		expect(out).toContain("<previous-task>");
		expect(out.indexOf("问题二")).toBeLessThan(out.indexOf("问题三"));
		expect(out).not.toContain("问题一"); expect(out).not.toContain("进度播报"); expect(out).not.toContain("已注入工单身份");
		expect(out.match(/\[问\]/g)).toHaveLength(3);
	});
	test("回答截到 2000 字；空历史 → 空串", () => {
		expect(buildCarryOverPrefix([m("user", "问"), m("assistant", "长".repeat(5000))])).not.toContain("长".repeat(2001));
		expect(buildCarryOverPrefix([])).toBe("");
	});
	test("2026-12-19 审查 B：2001 个码点的 emoji 回答截到截断点内仍是合法字符串（不含孤代理）", () => {
		// 首个码点用 BMP 字符把截断点（2000 个 code unit）对齐到 emoji 高代理的中间：slice(0,2000)
		// 恰好切在一对代理之间——旧行为会产出孤代理串（发模型 API 可能被拒）。
		const answer = `问${"😀".repeat(2000)}`; // 2001 个码点 = 4001 个 code unit
		const out = buildCarryOverPrefix([m("user", "为何"), m("assistant", answer)]);
		const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
		expect(lone.test(out)).toBe(false); // 整个前缀无孤代理
		const ansStart = out.indexOf("[答] ") + "[答] ".length;
		const a = out.slice(ansStart, out.indexOf("</previous-"));
		expect([...a].length).toBeLessThanOrEqual(2000); // 码点数不超上限
		expect(a.includes("😀")).toBe(true); // 保留的是完整 emoji，不是空串了事
	});
	test("2026-12-19 审查 B：历史形状畸形（text 缺失）不抛 TypeError，按空串处理", () => {
		expect(() => buildCarryOverPrefix([{ at: "2026-12-19T09:00:00.000Z", role: "r", who: "assistant" } as unknown as HistMsg])).not.toThrow();
		expect(() => buildCarryOverPrefix([m("user", ""), { at: "", role: "r", who: "user" } as unknown as HistMsg])).not.toThrow();
	});
});
