// WecomChannelPanel — CU-2 #4 频道页体验：多频道配置（type: wecom | mock）+ 四态连接状态灯 + 测试发送 + 单频道启停 + secret 脱敏回显。
// 数据源：GET /channels（脱敏配置）+ GET /channels/status（Adapter 四态回调汇聚，3s 轮询——比接 SSE 总线侵入小）。
// 保存走 delta 重连（POST /channels/save）：只重连新增/变更的频道，未变频道连接不断（面板文案如实反映）。
// secret 永不回传明文：masked 回显（***尾4）原样回存 = 后端合并语义保留真实值；「更换」后才允许输入新值。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "./api";

type Ch = {
  type?: "wecom" | "mock"; name: string; botId?: string; secret?: string; secretEnv?: string;
  role: string; enabled?: boolean; masked?: boolean; secretReady?: boolean;
};
type StatusInfo = { status: "connected" | "connecting" | "error" | "disconnected"; detail?: string; at?: string };

// 四态状态灯：绿=已连接 / 黄=连接中 / 红=错误 / 灰=未连接（U1：内联硬编码色 → 语义 token）
const LAMP: Record<StatusInfo["status"], { color: string; label: string }> = {
  connected: { color: "var(--success)", label: "已连接" },
  connecting: { color: "var(--warning)", label: "连接中" },
  error: { color: "var(--danger)", label: "错误" },
  disconnected: { color: "var(--text-4)", label: "未连接" },
};

export function WecomChannelPanel({ onError }: { onError: (e: string) => void }) {
	const [channels, setChannels] = useState<Ch[]>([]);
	const [roles, setRoles] = useState<Record<string, { displayName: string }>>({});
	const [statuses, setStatuses] = useState<Record<string, StatusInfo>>({});
	const [status, setStatus] = useState("");
	const [secretEdit, setSecretEdit] = useState<Record<string, boolean>>({}); // 频道名 → 是否处于「更换 secret」输入态
	const [testSend, setTestSend] = useState<Record<string, { chatId: string; text: string; msg: string }>>({});
	const timer = useRef<ReturnType<typeof setInterval> | null>(null);

	const refresh = () => {
		api<{ channels: Ch[] }>("/channels").then((d) => setChannels(d.channels ?? [])).catch((e) => onError(e.message));
		api<Record<string, { displayName: string }>>("/roles").then(setRoles).catch(() => {});
	};
	const refreshStatuses = () => {
		api<{ statuses: Record<string, StatusInfo> }>("/channels/status").then((d) => setStatuses(d.statuses ?? {})).catch(() => {});
	};
	useEffect(() => {
		refresh();
		refreshStatuses();
		timer.current = setInterval(refreshStatuses, 3000); // 状态灯轮询：Adapter 状态回调 → manager → 本接口
		return () => { if (timer.current) clearInterval(timer.current); };
	}, []);
	const update = (i: number, k: keyof Ch, v: any) => setChannels((cs) => cs.map((c, x) => (x === i ? { ...c, [k]: v } : c)));
	const add = () => setChannels((cs) => [...cs, { type: "wecom", name: `频道${cs.length + 1}`, botId: "", secret: "", role: "analyst", enabled: true }]);
	const remove = (i: number) => setChannels((cs) => cs.filter((_, x) => x !== i));

	const saveAll = async () => {
		setStatus("保存中…（delta 重连：未变频道连接保持）");
		try {
			const r = await api<{ connected: string[]; kept: string[]; disconnected: string[] }>("/channels/save", { channels });
			setStatus(`✓ 已保存：重连 ${r.connected.length ? r.connected.join("、") : "无"}，保持连接 ${r.kept.length}，断开 ${r.disconnected.length}`);
			refresh();
			refreshStatuses();
		} catch (e: any) { setStatus(""); onError(e.message); }
	};

	// 单频道启停：立即生效（只断开/连接该频道，其它频道连接不受影响）；新频道未保存时后端 404 → 回退开关
	const toggle = async (i: number, name: string, enabled: boolean) => {
		try {
			const r = await api<{ connected: string[]; disconnected: string[] }>("/channels/toggle", { name, enabled });
			setStatus(`✓ ${name} 已${enabled ? "启用（重连）" : "停用（断开）"}${r.disconnected.length ? "" : ""}`);
			refreshStatuses();
		} catch (e: any) {
			update(i, "enabled", !enabled); // 回退 UI，保持与盘上真实状态一致
			onError(e.message);
		}
	};

	// 测试发送：选频道 → 填目标 chatId（群 id 或用户 id）→ 经 pushMessage 主动通道发送（无时效窗）
	const sendTest = async (name: string) => {
		const t = testSend[name] ?? { chatId: "", text: "", msg: "" };
		if (!t.chatId || !t.text) { setTestSend((m) => ({ ...m, [name]: { ...t, msg: "⚠ 需填目标 chatId 与文本" } })); return; }
		setTestSend((m) => ({ ...m, [name]: { ...t, msg: "发送中…" } }));
		try {
			await api("/channels/test-send", { name, chatId: t.chatId, text: t.text });
			setTestSend((m) => ({ ...m, [name]: { ...t, msg: "✓ 已送达" } }));
		} catch (e: any) { setTestSend((m) => ({ ...m, [name]: { ...t, msg: `✗ ${e.message}` } })); }
	};
	const setTest = (name: string, k: "chatId" | "text", v: string) =>
		setTestSend((m) => {
			const prev = m[name] ?? { chatId: "", text: "", msg: "" };
			return { ...m, [name]: { ...prev, [k]: v } };
		});

	// secret 脱敏回显（H8 沿用）：已配置的只展示尾 4 位/env 状态；「更换」后才出输入框。回存 masked 值不会覆盖真实 secret。
	const beginSecretEdit = (i: number, name: string) => { setSecretEdit((m) => ({ ...m, [name]: true })); update(i, "secret", ""); };
	const secretReadyHint = (c: Ch): { shown: boolean; node?: ReactNode } => {
		if (secretEdit[c.name] || !c.masked) return { shown: false };
		if (c.secretEnv) return { shown: true, node: <span className="secret-shown" title={`secret 存于环境变量 ${c.secretEnv}${c.secretReady ? "（已设置）" : "（未设置，连接会跳过）"}`}>
			{c.secretReady ? "✓" : "✗"} 已配置（env: {c.secretEnv}）</span> };
		if (c.secret) return { shown: true, node: <span className="secret-shown" title="真实 secret 不回显；原样保存不改动">已配置（尾 4 位 {c.secret.slice(-4)}）</span> };
		return { shown: false };
	};

	return <section className="page">
		<div className="notice"><span>⇄</span><div><b>频道</b><p>每个机器人固定干固定的活（频道绑定角色）。收到的消息按频道角色路由到全局对话，流式回复回企微。任意机器人发「日志 &lt;关键字&gt;」都可查测试环境日志。保存按 delta 重连——只重连改动过的频道，其它频道连接不断。type 选「mock 测试」可建内存假频道（验证状态灯/测试发送，不连真企微）。</p></div></div>
		<div className="channel-list">
			{channels.map((c, i) => {
				const st = statuses[c.name];
				const lamp = LAMP[st?.status ?? "disconnected"];
				const hint = secretReadyHint(c);
				return <article className="channel-card" key={i}>
				<header className="channel-head">
					<span title={st?.detail ? `${lamp.label}：${st.detail}` : lamp.label} style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
						<span style={{ width: 10, height: 10, borderRadius: "50%", background: lamp.color, display: "inline-block", boxShadow: `0 0 4px ${lamp.color}` }} />
						<span style={{ fontSize: 12, opacity: 0.75 }}>{lamp.label}</span>
					</span>
					<input className="channel-name" value={c.name} onChange={(e) => update(i, "name", e.target.value)} placeholder="频道名（如：日志机器人）" />
					<label className="chk" title="启停只影响该频道：停用=断开此频道连接并停收消息，其它频道不受影响"><input type="checkbox" checked={c.enabled !== false} onChange={(e) => toggle(i, c.name, e.target.checked)} />启用</label>
					<button className="ws-add" title="删除频道" onClick={() => remove(i)}>×</button>
				</header>
				<div className="channel-body">
					<div className="channel-row">
						<div className="channel-label"><b>类型</b><p>企微=真实微信机器人；mock=内存假频道（联调用）</p></div>
						<select value={c.type ?? "wecom"} onChange={(e) => update(i, "type", e.target.value)}>
							<option value="wecom">企微</option>
							<option value="mock">mock 测试</option>
						</select>
					</div>
					{(c.type ?? "wecom") === "wecom" && <>
					<div className="channel-row">
						<div className="channel-label"><b>Bot ID</b><p>企微智能机器人 bot_id</p></div>
						<input value={c.botId ?? ""} onChange={(e) => update(i, "botId", e.target.value)} placeholder="Bot ID" />
					</div>
					<div className="channel-row">
						<div className="channel-label"><b>Bot Secret</b><p>已配置的不回显明文；「更换」才覆盖</p></div>
						{hint.shown ? <span style={{ display: "flex", alignItems: "center", gap: 8, flex: 1 }}>
							{hint.node}
							<button className="ws-add" style={{ width: "auto", padding: "2px 10px" }} title="输入新 secret（旧值将被替换）" onClick={() => beginSecretEdit(i, c.name)}>更换</button>
						</span> : <input type="password" value={c.secret ?? ""} onChange={(e) => update(i, "secret", e.target.value)} placeholder="Secret（或留空用 env，见下方 secretEnv）" />}
					</div>
					{!hint.shown && <div className="channel-row">
						<div className="channel-label"><b>Secret Env</b><p>env 变量名（设置后 secret 不落盘）</p></div>
						<input value={c.secretEnv ?? ""} onChange={(e) => update(i, "secretEnv", e.target.value)} placeholder="如 WE_COM_LOGBOT_SECRET" />
					</div>}
				</>}
					<div className="channel-row">
						<div className="channel-label"><b>绑定角色</b><p>该机器人收到的消息由这个角色处理</p></div>
						<select value={c.role} onChange={(e) => update(i, "role", e.target.value)}>
							{Object.entries(roles).map(([k, v]) => <option key={k} value={k}>{k} · {v.displayName}</option>)}
						</select>
					</div>
					<div className="channel-row">
						<div className="channel-label"><b>测试发送</b><p>经主动通道推送（填群 id 或用户 id）</p></div>
						<span style={{ display: "flex", gap: 6, flex: 1, flexWrap: "wrap", alignItems: "center" }}>
							<input style={{ maxWidth: 180 }} value={testSend[c.name]?.chatId ?? ""} onChange={(e) => setTest(c.name, "chatId", e.target.value)} placeholder="目标 chatId" />
							<input style={{ flex: 1, minWidth: 120 }} value={testSend[c.name]?.text ?? ""} onChange={(e) => setTest(c.name, "text", e.target.value)} placeholder="测试文本" />
							<button className="ws-add" style={{ width: "auto", padding: "2px 10px", flexShrink: 0 }} onClick={() => sendTest(c.name)}>发送</button>
							{testSend[c.name]?.msg && <span style={{ fontSize: 12, opacity: 0.8 }}>{testSend[c.name].msg}</span>}
						</span>
					</div>
				</div>
				</article>;
			})}
		</div>
		<div className="channel-foot-bar">
			<button className="ws-add" onClick={add}>＋ 新增频道</button>
			<button className="primary" onClick={saveAll}>保存并按需重连（{channels.length}）</button>
		</div>
		{status && <p className="channel-status">{status}</p>}
	</section>;
}
