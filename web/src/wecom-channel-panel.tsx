// WecomChannelPanel — 企微渠道配置（参照 Hermes 渠道页：卡片式、已配置/未配置徽章、清除凭证）。
// 渠道下拉只保留企微；处理角色从 /roles 动态拉取（角色自定义后此处自动同步）。
import { useEffect, useState } from "react";
import { api } from "./api";

type Cfg = { enabled: boolean; botId: string; secret: string; wsUrl: string; defaultRole: string };

export function WecomChannelPanel({ onError }: { onError: (e: string) => void }) {
	const [cfg, setCfg] = useState<Cfg | null>(null);
	const [roles, setRoles] = useState<Record<string, { displayName: string }>>({});
	const [status, setStatus] = useState("");
	useEffect(() => {
		api<{ cfg: Cfg | null }>("/wecom-channel").then((d) => setCfg(d.cfg ?? { enabled: false, botId: "", secret: "", wsUrl: "wss://openws.work.weixin.qq.com", defaultRole: "analyst" })).catch((e) => onError(e.message));
		api<Record<string, { displayName: string }>>("/roles").then(setRoles).catch(() => {});
	}, []);
	if (!cfg) return <section className="page"><div className="empty">加载中…</div></section>;
	const configured = Boolean(cfg.botId && cfg.secret);
	const set = (k: keyof Cfg, v: any) => setCfg({ ...cfg, [k]: v });
	const clear = async () => { setCfg({ ...cfg, enabled: false, botId: "", secret: "" }); setStatus("凭证已清除，点保存生效"); };
	const save = async () => {
		setStatus("保存并重连中…");
		try {
			const r = await api<{ enabled: boolean }>("/wecom-channel/save", { ...cfg });
			setStatus(r.enabled ? "✓ 已启用，企微消息将路由到全局对话" : "已停用");
		} catch (e: any) { setStatus(""); onError(e.message); }
	};
	return <section className="page">
		<h2 style={{ marginTop: 0 }}>频道</h2>
		<article className="channel-card">
			<header className="channel-head">
				<strong>💬 企微（WeCom 智能机器人）</strong>
				<span className={configured ? "pill ok" : "pill warn"}>{configured ? "已配置" : "未配置"}</span>
			</header>
			<div className="channel-body">
				<div className="channel-row">
					<div className="channel-label"><b>启用渠道</b><p>企微单聊 / 群聊 @机器人 消息路由到全局对话（流式回复）</p></div>
					<button className={cfg.enabled ? "switch on" : "switch"} onClick={() => set("enabled", !cfg.enabled)} aria-label="启用开关"><i /></button>
				</div>
				<div className="channel-row">
					<div className="channel-label"><b>Bot ID</b><p>企业微信智能机器人 bot_id</p></div>
					<input value={cfg.botId} onChange={(e) => set("botId", e.target.value)} placeholder="Bot ID" />
				</div>
				<div className="channel-row">
					<div className="channel-label"><b>Bot Secret</b><p>企业微信智能机器人 secret</p></div>
					<input type="password" value={cfg.secret} onChange={(e) => set("secret", e.target.value)} placeholder="Secret" />
				</div>
				<div className="channel-row">
					<div className="channel-label"><b>WS 地址</b><p>企微智能机器人长连接网关（一般不改）</p></div>
					<input value={cfg.wsUrl} onChange={(e) => set("wsUrl", e.target.value)} placeholder="wss://openws.work.weixin.qq.com" />
				</div>
				<div className="channel-row">
					<div className="channel-label"><b>处理角色</b><p>收到的消息由该角色处理</p></div>
					<div style={{ display: "flex", gap: 8, alignItems: "center" }}>
						<select value={cfg.defaultRole} onChange={(e) => set("defaultRole", e.target.value)}>
							{Object.entries(roles).map(([k, v]) => <option key={k} value={k}>{k} · {v.displayName}</option>)}
						</select>
						<button onClick={() => { location.hash = "#/roles"; }}>＋ 自定义</button>
					</div>
				</div>
				<div className="channel-foot">
					{configured && <button className="link-danger" onClick={clear}>清除凭证</button>}
					<button className="primary" onClick={save}>保存</button>
				</div>
			</div>
		</article>
		{status && <p className="channel-status">{status}</p>}
	</section>;
}
