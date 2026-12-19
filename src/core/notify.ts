// notify.ts — 定时任务企微推送配置。settings.json（UI 可配，保存即生效）优先，env WECOM_WEBHOOK 兜底。
// 读路径：runTask 每次推送前现读（一天几次的量级，文件读开销可忽略）→ UI 改配置无需重启内核。
// 写路径：/notify-config（admin 域）。总开关 wecomPushEnabled=false 直接短路推送（含失败告警）。
import { readFileSync, existsSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";

export type NotifyConfig = { wecomWebhook?: string; wecomPushEnabled?: boolean };

export function readNotifyConfig(agentDir: string): NotifyConfig {
	try {
		const f = join(agentDir, "settings.json");
		if (!existsSync(f)) return {};
		const s = JSON.parse(readFileSync(f, "utf8"));
		return {
			wecomWebhook: typeof s.wecomWebhook === "string" && s.wecomWebhook ? s.wecomWebhook : undefined,
			wecomPushEnabled: typeof s.wecomPushEnabled === "boolean" ? s.wecomPushEnabled : undefined,
		};
	} catch {
		return {}; // settings.json 损坏不阻塞推送兜底链
	}
}

/** 推送目标解析：总开关关 → undefined；UI 配置值优先；否则 env 兜底（存量 .env 部署不变）。 */
export function resolveWecomWebhook(agentDir: string, envHook: string | undefined): string | undefined {
	const cfg = readNotifyConfig(agentDir);
	if (cfg.wecomPushEnabled === false) return undefined;
	if (cfg.wecomWebhook) return cfg.wecomWebhook;
	return envHook || undefined;
}

/** 脱敏回显：key 参数只露尾 4 位；非 webhook 形态一律整串打码。 */
export function maskWebhook(hook: string): string {
	const i = hook.indexOf("key=");
	if (i >= 0) return hook.slice(0, i + 4) + "****" + hook.slice(-4);
	return hook.length > 30 ? `${hook.slice(0, 24)}…****` : "****";
}

export async function sendWecomText(hook: string, content: string): Promise<{ ok: boolean; err?: string }> {
	try {
		const r = await fetch(hook, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ msgtype: "text", text: { content } }),
		});
		const j = (await r.json().catch(() => ({}))) as { errcode?: number; errmsg?: string };
		if (j?.errcode === 0) return { ok: true };
		return { ok: false, err: j?.errmsg ?? `http ${r.status}` };
	} catch (e) {
		return { ok: false, err: (e as Error).message };
	}
}

// ---- 推送目标（可管理实体）：WF_ROOT/notify-targets.json，频道面板 CRUD，定时任务按 id 多选 ----

export type NotifyTarget = { id: string; name: string; type: "wecom-webhook"; webhook: string; enabled: boolean };

export function notifyTargetsFile(wfRoot: string): string {
	return join(wfRoot, "notify-targets.json");
}

export function loadNotifyTargets(wfRoot: string): NotifyTarget[] {
	try {
		const f = notifyTargetsFile(wfRoot);
		if (!existsSync(f)) return [];
		const arr = JSON.parse(readFileSync(f, "utf8"));
		if (!Array.isArray(arr)) return [];
		return arr.filter((t): t is NotifyTarget => !!t && typeof t.id === "string" && typeof t.webhook === "string");
	} catch {
		return [];
	}
}

export function saveNotifyTargets(wfRoot: string, targets: NotifyTarget[]): void {
	const f = notifyTargetsFile(wfRoot);
	const tmp = f + ".tmp";
	writeFileSync(tmp, JSON.stringify(targets, null, 2));
	renameSync(tmp, f); // 原子写：不留半截文件（对齐 mcp-config/saveSched 模式）
}

export type PushDestination = { id: string; name: string; webhook: string };

/**
 * 任务推送目的地解析：总开关关 → []（含失败告警一起停）；
 * 任务显式选了目标 → 只推启用的匹配项；若选中的目标全部失效（删/停用）→ 回退全局兑底
 * （与 UI 承诺一致：监控不静默蒸发）；未选 → 全局兑底（settings webhook → env WECOM_WEBHOOK）。
 */
export function pushDestinationsForTask(agentDir: string, wfRoot: string, envHook: string | undefined, taskTargets?: string[]): PushDestination[] {
	const cfg = readNotifyConfig(agentDir);
	if (cfg.wecomPushEnabled === false) return [];
	const globalFallback = (): PushDestination[] => {
		const hook = cfg.wecomWebhook || envHook || "";
		return hook ? [{ id: "global", name: "全局兑底", webhook: hook }] : [];
	};
	if (Array.isArray(taskTargets) && taskTargets.length) {
		const store = loadNotifyTargets(wfRoot);
		const hits = store.filter((t) => t.enabled && taskTargets.includes(t.id)).map(({ id, name, webhook }) => ({ id, name, webhook }));
		return hits.length ? hits : globalFallback();
	}
	return globalFallback();
}
