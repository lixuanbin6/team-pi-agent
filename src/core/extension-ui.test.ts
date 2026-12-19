// extension-ui.test.ts — buildExtensionUIContext 针对性单测：频道会话（企微）里插件经 ctx.ui 发起的确认/选择不等待
// 与 ask-gate 同口径：应答走 pendingAsks 表（/ask 路由同款通路）；任何用例都不真等 90 秒超时（能摘的定时器一律 clearTimeout）。
import { describe, expect, test } from "bun:test";
import { buildExtensionUIContext } from "./extension-ui";
import { pendingAsks } from "./ask-gate";

/** 兜底清理：把某会话残留的提问卡摘掉（摘定时器 + 移出表 + 放行等待者），用例绝不挂到 90s 真定时器 */
function drainPendingOf(key: string, answer: string): void {
	for (const [id, e] of pendingAsks) {
		if (e.key === key) {
			clearTimeout(e.timer);
			pendingAsks.delete(id);
			e.resolve(answer);
		}
	}
}

describe("buildExtensionUIContext · 频道会话（wecom:）不建卡不等待", () => {
	const KEY = "wecom:测试频道:u1:assistant";

	test("confirm 立即得到 false，pendingAsks 不新增", async () => {
		const before = pendingAsks.size;
		const p = buildExtensionUIContext(KEY).confirm("标题", "内容");
		await Promise.resolve(); // 让同步段先跑完（若建卡则已入表）
		const sizeAfterTick = pendingAsks.size; // 建卡与否此刻定格（必须在兜底清理之前取样）
		drainPendingOf(KEY, "取消"); // 兜底：万一建了卡（改前行为），摘掉不真等 90s
		expect(sizeAfterTick).toBe(before); // 不建卡
		expect(await p).toBe(false); // 立即 false（与 90s 超时语义一致）
	});

	test("select 立即得到 undefined，pendingAsks 不新增", async () => {
		const before = pendingAsks.size;
		const p = buildExtensionUIContext(KEY).select("标题", ["A", "B"]);
		await Promise.resolve();
		const sizeAfterTick = pendingAsks.size; // 同上：清理前取样
		drainPendingOf(KEY, "A"); // 兜底同上
		expect(sizeAfterTick).toBe(before); // 不建卡
		expect(await p).toBeUndefined(); // 立即 undefined（与 90s 超时语义一致）
	});
});

describe("buildExtensionUIContext · Web 会话钉住不变（建卡 + pendingAsks 应答）", () => {
	const KEY = "HLKCRM-1:developer";

	test("confirm：建卡入表，应答「确认」得 true", async () => {
		const before = pendingAsks.size;
		const p = buildExtensionUIContext(KEY).confirm("标题", "内容");
		await Promise.resolve(); // 让同步段先跑完（pendingAsks.set + emit）
		expect(pendingAsks.size).toBe(before + 1); // 建了一张卡
		const hit = [...pendingAsks].find(([, e]) => e.key === KEY);
		expect(hit).toBeDefined();
		const [id, entry] = hit!;
		expect(entry.question).toBe("标题\n内容"); // confirm 把标题+正文合成一问
		expect(entry.options).toEqual(["确认", "取消"]);
		entry.resolve("确认"); // 模拟 POST /ask 的回答路径
		expect(await p).toBe(true);
		clearTimeout(entry.timer); // 不等 90s 真定时器
		pendingAsks.delete(id);
	});

	test("select：建卡入表，应答「B」得「B」", async () => {
		const before = pendingAsks.size;
		const p = buildExtensionUIContext(KEY).select("标题", ["A", "B"]);
		await Promise.resolve();
		expect(pendingAsks.size).toBe(before + 1);
		const hit = [...pendingAsks].find(([, e]) => e.key === KEY);
		expect(hit).toBeDefined();
		const [id, entry] = hit!;
		entry.resolve("B");
		expect(await p).toBe("B");
		clearTimeout(entry.timer);
		pendingAsks.delete(id);
	});
});
