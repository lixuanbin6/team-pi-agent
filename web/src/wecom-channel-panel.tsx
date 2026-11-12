// WecomChannelPanel — 频道配置：多频道列表（每个 bot 固定角色），增删改+保存热重连。
// 渠道目前只做企微；处理角色从 /roles 动态拉取（角色菜单自定义后自动同步）。
import { useEffect, useState } from "react";
import { api } from "./api";

type Ch = { name: string; botId: string; secret: string; role: string; enabled?: boolean };

export function WecomChannelPanel({ onError }: { onError: (e: string) => void }) {
	const [channels, setChannels] = useState<Ch[]>([]);
	const [roles, setRoles] = useState<Record<string, { displayName: string }>>({});
	const [status, setStatus] = useState("");
	const refresh = () => {
		api<{ channels: Ch[] }>("/wecom-channels").then((d) => setChannels(d.channels ?? [])).catch((e) => onError(e.message));
		api<Record<string, { displayName: string }>>("/roles").then(setRoles).catch(() => {});
	};
	useEffect(refresh, []);
	const update = (i: number, k: keyof Ch, v: any) => setChannels((cs) => cs.map((c, x) => (x === i ? { ...c, [k]: v } : c)));
	const add = () => setChannels((cs) => [...cs, { name: `频道${cs.length + 1}`, botId: "", secret: "", role: "analyst", enabled: true }]);
	const remove = (i: number) => setChannels((cs) => cs.filter((_, x) => x !== i));
	const saveAll = async () => {
		setStatus("保存并重连中…");
		try {
			const r = await api<{ connected: number }>("/wecom-channels/save", { channels });
			setStatus(`✓ 已保存并重连 ${r.connected} 个频道`);
		} catch (e: any) { setStatus(""); onError(e.message); }
	};
	return <section className="page">
		<div className="notice"><span>⇄</span><div><b>频道</b><p>每个机器人固定干固定的活（频道绑定角色）。收到的消息按频道角色路由到全局对话，流式回复回企微。任意机器人发「日志 &lt;关键字&gt;」都可查测试环境日志。保存即热重连。</p></div></div>
		<div className="channel-list">
			{channels.map((c, i) => <article className="channel-card" key={i}>
				<header className="channel-head">
					<input className="channel-name" value={c.name} onChange={(e) => update(i, "name", e.target.value)} placeholder="频道名（如：日志机器人）" />
					<label className="chk"><input type="checkbox" checked={c.enabled !== false} onChange={(e) => update(i, "enabled", e.target.checked)} />启用</label>
					<button className="ws-add" title="删除频道" onClick={() => remove(i)}>×</button>
				</header>
				<div className="channel-body">
					<div className="channel-row">
						<div className="channel-label"><b>Bot ID</b><p>企微智能机器人 bot_id</p></div>
						<input value={c.botId} onChange={(e) => update(i, "botId", e.target.value)} placeholder="Bot ID" />
					</div>
					<div className="channel-row">
						<div className="channel-label"><b>Bot Secret</b><p>企微智能机器人 secret</p></div>
						<input type="password" value={c.secret} onChange={(e) => update(i, "secret", e.target.value)} placeholder="Secret" />
					</div>
					<div className="channel-row">
						<div className="channel-label"><b>绑定角色</b><p>该机器人收到的消息由这个角色处理</p></div>
						<select value={c.role} onChange={(e) => update(i, "role", e.target.value)}>
							{Object.entries(roles).map(([k, v]) => <option key={k} value={k}>{k} · {v.displayName}</option>)}
						</select>
					</div>
				</div>
			</article>)}
		</div>
		<div className="channel-foot-bar">
			<button className="ws-add" onClick={add}>＋ 新增频道</button>
			<button className="primary" onClick={saveAll}>保存并重连（{channels.length}）</button>
		</div>
		{status && <p className="channel-status">{status}</p>}
	</section>;
}
