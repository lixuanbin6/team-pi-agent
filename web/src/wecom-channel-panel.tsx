// WecomChannelPanel — 企微渠道配置（enabled/botId/secret/wsUrl/defaultRole），保存即热重连。
import { useEffect, useState } from "react";
import { api } from "./api";

type Cfg = { enabled: boolean; botId: string; secret: string; wsUrl: string; defaultRole: string };

export function WecomChannelPanel({ onError }: { onError: (e: string) => void }) {
	const [cfg, setCfg] = useState<Cfg | null>(null);
	const [status, setStatus] = useState("");
	useEffect(() => { api<{ cfg: Cfg | null }>("/wecom-channel").then((d) => setCfg(d.cfg)).catch((e) => onError(e.message)); }, []);
	if (!cfg) return <section className="page"><div className="empty">加载中…</div></section>;
	const set = (k: keyof Cfg, v: any) => setCfg({ ...cfg, [k]: v });
	const save = async () => {
		setStatus("保存并重连中…");
		try {
			const r = await api<{ enabled: boolean }>("/wecom-channel/save", { ...cfg });
			setStatus(r.enabled ? "✓ 已启用，企微消息将路由到全局对话" : "已停用");
		} catch (e: any) { setStatus(""); onError(e.message); }
	};
	return <section className="page">
		<div className="notice"><span>◉</span><div><b>企微渠道（WS 双向）</b><p>启用后企微单聊/@机器人消息路由到全局对话（按 defaultRole 处理），回复流式回企微。保存即热重连，无需重启。</p></div></div>
		<div className="role-form">
			<label className="chk"><input type="checkbox" checked={cfg.enabled} onChange={(e) => set({ "enabled": e.target.checked })} />启用渠道</label>
			<label>Bot ID<input value={cfg.botId} onChange={(e) => set("botId", e.target.value)} placeholder="企微智能机器人 bot_id" /></label>
			<label>Secret<input type="password" value={cfg.secret} onChange={(e) => set("secret", e.target.value)} /></label>
			<label>WS 地址<input value={cfg.wsUrl} onChange={(e) => set("wsUrl", e.target.value)} placeholder="wss://openws.work.weixin.qq.com" /></label>
			<label>处理角色<select value={cfg.defaultRole} onChange={(e) => set("defaultRole", e.target.value)}>{["analyst", "developer", "pi"].map((r) => <option key={r} value={r}>{r}</option>)}</select></label>
			<button className="primary" onClick={save}>保存并重连</button>
			{status && <p>{status}</p>}
		</div>
	</section>;
}
