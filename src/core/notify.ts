// notify.ts — 定时任务企微推送配置。settings.json（UI 可配，保存即生效）优先，env WECOM_WEBHOOK 兜底。
// 读路径：runTask 每次推送前现读（一天几次的量级，文件读开销可忽略）→ UI 改配置无需重启内核。
// 写路径：/notify-config（admin 域）。总开关 wecomPushEnabled=false 直接短路推送（含失败告警）。
import { readFileSync, existsSync } from "node:fs";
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
