// WecomChannelPanel — CU-2 #4 频道页列表化重做：每频道一行卡片（状态灯 + 名称 + chips + 右侧操作：启停/测试发送/编辑/删除），
// 新增/编辑收进通用 Modal 弹窗（lock=true 防丢输入；观感与字阶参照供应商弹窗 provider-form.css）——卡片不再有常驻表单。
// 数据源：GET /channels（脱敏配置）+ GET /channels/status（Adapter 四态回调汇聚，3s 轮询——比接 SSE 总线侵入小）。
// 保存走 delta 重连（POST /channels/save）：弹窗保存 / 删除确认后按全量列表提交，只重连新增/变更频道，未变频道连接不断。
// secret 永不回传明文：masked 回显（***尾4）原样回存 = 后端合并语义保留真实值；「更换」后才允许输入新值。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "./api";
import { Modal } from "./components/Modal";
import { uiConfirm, uiPrompt } from "./ui";
import type { ToastLevel } from "./lib";
import "./wecom-channel-panel.css"; // 行卡片与弹窗私有样式（公共件复用 style.css：.row-card/.set-lamp/.chips/.switch/.danger-btn/.set-field）

type NotifyCfg = { wecomWebhook: string | null; envFallback: string | null; active: string | null; pushEnabled: boolean; source: "settings" | "env" | null };
type Ch = {
  type?: "wecom" | "mock"; name: string; botId?: string; secret?: string; secretEnv?: string;
  role: string; enabled?: boolean; masked?: boolean; secretReady?: boolean;
};
type StatusInfo = { status: "connected" | "connecting" | "error" | "disconnected"; detail?: string; at?: string };
type SaveResult = { connected: string[]; kept: string[]; disconnected: string[] };

// 四态状态灯（.set-lamp 语义类）：ok=已连接 / warn=连接中 / error=错误 / off=未连接（无修饰类）
const LAMP: Record<StatusInfo["status"], { cls: string; label: string }> = {
  connected: { cls: "ok", label: "已连接" },
  connecting: { cls: "warn", label: "连接中" },
  error: { cls: "error", label: "错误" },
  disconnected: { cls: "", label: "未连接" },
};
const TYPE_LABEL: Record<"wecom" | "mock", string> = { wecom: "企微", mock: "mock" };

// 新增/编辑弹窗状态：edit 模式记录原列表下标与标题用的冻结名称（编辑中改名不影响标题）；secretEdit 标记 masked 回显 →「更换」后的输入态
type Form = { mode: "add" | "edit"; idx?: number; titleName: string; draft: Ch; secretEdit: boolean };

export function WecomChannelPanel({ onError }: { onError: (e: string, level?: ToastLevel) => void }) {
	const [channels, setChannels] = useState<Ch[]>([]);
	const [roles, setRoles] = useState<Record<string, { displayName: string }>>({});
	const [statuses, setStatuses] = useState<Record<string, StatusInfo>>({});
	const [form, setForm] = useState<Form | null>(null);
	const [formError, setFormError] = useState(""); // 保存失败留在弹窗内提示，不弹全局 toast
	const [saving, setSaving] = useState(false); // 保存提交中（禁用按钮防双击重复提交）
	const [testLast, setTestLast] = useState<Record<string, { chatId: string; text: string }>>({}); // 测试发送上次输入（作为默认值）
	const [notify, setNotify] = useState<NotifyCfg | null>(null);
	const [hookInput, setHookInput] = useState("");
	const [notifySaving, setNotifySaving] = useState(false);
	const formBodyRef = useRef<HTMLDivElement>(null);
	const formOpen = form !== null;
	useEffect(() => { if (formOpen) formBodyRef.current?.querySelector<HTMLElement>("input:not(:disabled)")?.focus(); }, [formOpen]); // 弹窗打开聚焦第一个输入框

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
		const timer = setInterval(refreshStatuses, 3000); // 状态灯轮询：Adapter 状态回调 → manager → 本接口
		return () => clearInterval(timer);
	}, []);

	// 推送通知配置：UI 保存即生效（settings 优先/env 兑底），总开关关掉后定时任务不再推企微
	const loadNotify = () => api<NotifyCfg>("/notify-config").then(setNotify).catch(() => {});
	useEffect(() => { loadNotify(); }, []);
	const saveNotify = async (patch: { wecomWebhook?: string; wecomPushEnabled?: boolean; clear?: boolean }) => {
		setNotifySaving(true);
		try {
			await api("/notify-config", patch);
			onError(patch.clear ? "已清除 UI 配置，回退 env 兑底" : "✓ 推送配置已保存（下个任务运行即生效，无需重启）", "info");
			setHookInput("");
			loadNotify();
		} catch (e) { onError(e instanceof Error ? e.message : String(e)); }
		finally { setNotifySaving(false); }
	};
	const testNotify = async () => {
		setNotifySaving(true);
		try {
			const r = await api<{ ok: boolean; err?: string }>("/notify-config/test", {});
			onError(r.ok ? "✓ 测试消息已发送，请在企微群确认" : `✗ ${r.err ?? "发送失败"}`, r.ok ? "info" : "warn");
		} catch (e) { onError(e instanceof Error ? e.message : String(e)); }
		finally { setNotifySaving(false); }
	};

	const patch = (p: Partial<Ch>) => setForm((f) => (f ? { ...f, draft: { ...f.draft, ...p } } : f));
	const openAdd = () => { setFormError(""); setForm({ mode: "add", titleName: "", draft: { type: "wecom", name: `频道${channels.length + 1}`, botId: "", secret: "", secretEnv: "", role: Object.keys(roles)[0] ?? "analyst", enabled: true }, secretEdit: false }); };
	const openEdit = (i: number) => { setFormError(""); setForm({ mode: "edit", idx: i, titleName: channels[i].name, draft: { ...channels[i] }, secretEdit: false }); };
	const closeForm = () => { setForm(null); setFormError(""); };

	// 全量列表提交（delta 重连逻辑在服务端）：只重连新增/变更频道，未变频道连接不断；重连数走 toast
	const persist = async (list: Ch[], note: string) => {
		const r = await api<SaveResult>("/channels/save", { channels: list });
		onError(`${note}：重连 ${r.connected.length ? r.connected.join("、") : "无"}，保持连接 ${r.kept.length}，断开 ${r.disconnected.length}`, "info");
		refresh();
		refreshStatuses();
	};
	const save = async () => {
		if (!form || saving) return;
		const name = form.draft.name.trim();
		if (!name) { setFormError("请填写频道名称"); return; }
		const draft = { ...form.draft, name };
		const list = form.mode === "add" ? [...channels, draft] : channels.map((c, x) => (x === form.idx ? draft : c));
		setSaving(true); setFormError("");
		try { await persist(list, form.mode === "add" ? `已新增 ${name}` : `已保存 ${name}`); closeForm(); }
		catch (e: any) { setFormError(e.message); } // 失败留在弹窗内
		finally { setSaving(false); }
	};

	// 单频道启停：立即生效（只断开/连接该频道，其它频道不受影响）；乐观翻转，失败回退保持与盘上真实状态一致
	const toggle = async (i: number, name: string, enabled: boolean) => {
		setChannels((cs) => cs.map((c, x) => (x === i ? { ...c, enabled } : c)));
		try {
			await api<{ connected: string[]; disconnected: string[] }>("/channels/toggle", { name, enabled });
			onError(`✓ ${name} 已${enabled ? "启用（重连）" : "停用（断开）"}`, "info");
			refreshStatuses();
		} catch (e: any) {
			setChannels((cs) => cs.map((c, x) => (x === i ? { ...c, enabled: !enabled } : c))); // 回退 UI
			onError(e.message);
		}
	};

	// 测试发送：行内入口 → 两次输入弹层（记住上次值作默认）→ 经 pushMessage 主动通道发送（无时效窗）；结果走 toast
	const sendTest = async (name: string) => {
		const last = testLast[name] ?? { chatId: "", text: "" };
		const chatId = await uiPrompt(`测试发送 · ${name}：目标 chatId（群 id 或用户 id）`, last.chatId);
		if (chatId === null) return;
		const text = await uiPrompt(`测试发送 · ${name}：发送文本`, last.text || "ping");
		if (text === null) return;
		if (!chatId.trim() || !text.trim()) { onError("⚠ 需填目标 chatId 与文本", "warn"); return; }
		setTestLast((m) => ({ ...m, [name]: { chatId: chatId.trim(), text } }));
		try { await api("/channels/test-send", { name, chatId: chatId.trim(), text }); onError(`✓ ${name} 测试已送达`, "info"); }
		catch (e: any) { onError(`✗ ${e.message}`); }
	};

	// 删除：危险软底二次确认 → 全量列表提交持久化（该频道连接同时断开）
	const remove = async (i: number) => {
		const c = channels[i];
		if (!(await uiConfirm(`删除频道 ${c.name}？（连接将断开，不可恢复）`, { danger: true }))) return;
		const list = channels.filter((_, x) => x !== i);
		setChannels(list);
		try { await persist(list, `已删除 ${c.name}`); }
		catch (e: any) { refresh(); refreshStatuses(); onError(e.message); }
	};

	// secret 脱敏回显（H8 沿用）：已配置的只展示尾 4 位/env 状态；「更换」后才出输入框。回存 masked 值不会覆盖真实 secret。
	const secretHint = (c: Ch): ReactNode | null => {
		if (!c.masked) return null;
		if (c.secretEnv) return <span className="secret-shown" title={`secret 存于环境变量 ${c.secretEnv}${c.secretReady ? "（已设置）" : "（未设置，连接会跳过）"}`}>
			{c.secretReady ? "✓" : "✗"} 已配置（env: {c.secretEnv}）</span>;
		if (c.secret) return <span className="secret-shown" title="真实 secret 不回显；原样保存不改动">已配置（尾 4 位 {c.secret.slice(-4)}）</span>;
		return null;
	};

	return <section className="page">
		<div className="notice"><span>⇄</span><div><b>频道</b><p title="收到的消息按频道绑定角色路由到全局对话，流式回复回企微；任意机器人发「日志+关键字」可查测试环境日志；保存按 delta 重连（只重连改动过的频道，其它连接不断）；type 选「mock 测试」可建内存假频道（验证状态灯/测试发送，不连真企微）">每个机器人绑一个角色，消息按频道路由；保存只重连改动过的频道。</p></div></div>
		<header className="set-head">
			<strong>频道列表</strong>
			<span className="set-hint" title="频道绑定角色；启停只影响该频道；已配置的 secret 不回显明文">多频道配置，按需重连不断其它连接</span>
			<div className="set-head-actions">
				<button className="primary" onClick={openAdd}>＋ 新增频道</button>
			</div>
		</header>
		<div className="ch-list">
			{channels.map((c, i) => {
				const st = statuses[c.name];
				const lamp = LAMP[st?.status ?? "disconnected"];
				const enabled = c.enabled !== false;
				return <article className="row-card ch-row" key={c.name + i}>
					<span className="ch-lamp" title={st?.detail ? `${lamp.label}：${st.detail}` : lamp.label}>
						<i className={lamp.cls ? `set-lamp ${lamp.cls}` : "set-lamp"} aria-hidden="true" />
						<span>{lamp.label}</span>
					</span>
					<strong className="ch-name" title={c.name}>{c.name}</strong>
					<div className="chips">
						<code title={(c.type ?? "wecom") === "wecom" ? "企微=真实微信机器人" : "mock=内存假频道（联调用，不连真企微）"}>{TYPE_LABEL[c.type ?? "wecom"]}</code>
						<code title="该机器人收到的消息由这个角色处理">{c.role}{roles[c.role] ? ` · ${roles[c.role].displayName}` : ""}</code>
						<code className={enabled ? "is-ok" : "is-off"}>{enabled ? "已启用" : "已停用"}</code>
						{c.secretEnv
							? <code className="is-ok" title={`secret 存于环境变量 ${c.secretEnv}${c.secretReady ? "（已设置）" : "（未设置，连接会跳过）"}`}>密钥 env {c.secretEnv} {c.secretReady ? "✓" : "✗"}</code>
							: c.masked && c.secret
								? <code title="真实 secret 不回显；原样保存不改动">密钥 尾 4 位 {c.secret.slice(-4)}</code>
								: <code className="is-warn" title="未配置 secret（可留空用 env）">密钥 未配置</code>}
					</div>
					<div className="ch-actions">
						<button className={enabled ? "switch on" : "switch"} aria-label={`${c.name} 启停开关`} title={enabled ? "停用：断开此频道并停收消息，其它频道不受影响" : "启用：重连此频道"} onClick={() => toggle(i, c.name, !enabled)}><i /></button>
						<button className="plink" onClick={() => sendTest(c.name)}>测试发送</button>
						<button className="plink" onClick={() => openEdit(i)}>编辑</button>
						<button className="danger-btn" onClick={() => remove(i)}>删除</button>
					</div>
				</article>;
			})}
			{!channels.length && <p className="ch-empty">还没有频道——点右上「＋ 新增频道」。</p>}
		</div>
		<article className="row-card notify-card">
			<div className="chips">
				<strong>推送通知</strong>
				<code className={notify?.pushEnabled ? "is-ok" : "is-warn"}>{notify?.pushEnabled ? "推送已启用" : "推送已关"}</code>
				<code title="优先级：UI 保存值 > env WECOM_WEBHOOK 兑底">来源：{notify?.source === "settings" ? "UI 配置" : notify?.source === "env" ? "env 兑底" : "未配置"}</code>
				{notify?.active && <code title="当前生效的 webhook（脱敏）">生效：{notify.active}</code>}
			</div>
			<div className="notify-row">
				<button className={notify?.pushEnabled ? "switch on" : "switch"} aria-label="推送总开关" title={notify?.pushEnabled ? "关闭：定时任务不再推企微（含失败告警），历史仍在任务面板可见" : "打开：定时巡检报告与失败告警推送到下方 webhook"} onClick={() => saveNotify({ wecomPushEnabled: !(notify?.pushEnabled !== false) })} disabled={notifySaving}><i /></button>
				<input className="notify-input" value={hookInput} onChange={(e) => setHookInput(e.target.value)} placeholder={notify?.wecomWebhook ? `已保存：${notify.wecomWebhook}（输入新值覆盖）` : "企微群机器人 Webhook（https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…）"} />
				<button className="primary" disabled={notifySaving || !hookInput.trim()} onClick={() => saveNotify({ wecomWebhook: hookInput.trim() })}>{notifySaving ? "处理中…" : "保存推送配置"}</button>
				<button className="plink" disabled={notifySaving} onClick={testNotify} title="向当前生效的 webhook 发一条测试消息">测试推送</button>
				{notify?.source === "settings" && <button className="plink" disabled={notifySaving} onClick={() => saveNotify({ clear: true })} title="删除 UI 保存值，回退到 env WECOM_WEBHOOK 兑底">清除</button>}
			</div>
			{notify?.envFallback && <p className="notify-hint">env 兑底：{notify.envFallback}（UI 未保存值时生效）</p>}
		</article>
		{form && <Modal className="channel-modal" lock title={form.mode === "add" ? "新增频道" : `编辑频道 · ${form.titleName}`} onClose={closeForm}>
			<p className="ch-form-desc">{form.mode === "add" ? "每个机器人绑一个角色，消息按频道路由；类型选 mock 可建内存假频道联调。" : "改类型 / Bot 凭据或绑定角色；保存按 delta 重连，未变频道连接不断。"}</p>
			<div className="ch-form-body" ref={formBodyRef}>
				<label className="set-field"><span>名称</span><input value={form.draft.name} onChange={(e) => patch({ name: e.target.value })} placeholder="频道名（如：日志机器人）" /></label>
				<label className="set-field"><span title="企微=真实微信机器人；mock=内存假频道（联调用）">类型</span>
					<select value={form.draft.type ?? "wecom"} onChange={(e) => patch({ type: e.target.value as Ch["type"] })}>
						<option value="wecom">企微</option>
						<option value="mock">mock 测试</option>
					</select>
				</label>
				{(form.draft.type ?? "wecom") === "wecom" && <>
					<label className="set-field"><span title="企微智能机器人 bot_id">Bot ID</span><input value={form.draft.botId ?? ""} onChange={(e) => patch({ botId: e.target.value })} placeholder="Bot ID" /></label>
					<div className="set-field"><span title="已配置的不回显明文；「更换」才覆盖">Bot Secret</span>
						{form.secretEdit || !form.draft.masked
							? <input type="password" value={form.draft.secret ?? ""} onChange={(e) => patch({ secret: e.target.value })} placeholder="Secret（或留空用 env，见下方 Secret Env）" />
							: <span className="ch-secret-row">{secretHint(form.draft)}<button className="plink" title="输入新 secret（旧值将被替换）" onClick={() => { patch({ secret: "" }); setForm((f) => (f ? { ...f, secretEdit: true } : f)); }}>更换</button></span>}
					</div>
					{(form.secretEdit || !form.draft.masked) && <label className="set-field"><span title="env 变量名（设置后 secret 不落盘）">Secret Env</span><input value={form.draft.secretEnv ?? ""} onChange={(e) => patch({ secretEnv: e.target.value })} placeholder="如 WE_COM_LOGBOT_SECRET" /></label>}
				</>}
				<label className="set-field"><span title="该机器人收到的消息由这个角色处理">绑定角色</span>
					<select value={form.draft.role} onChange={(e) => patch({ role: e.target.value })}>
						{Object.entries(roles).map(([k, v]) => <option key={k} value={k}>{k} · {v.displayName}</option>)}
					</select>
				</label>
			</div>
			{formError && <p className="ch-form-error" role="alert">{formError}</p>}
			<div className="ch-form-foot">
				<p><span>i</span> {form.mode === "add" ? "保存按 delta 重连：未变频道连接不断。" : "已配置 secret 不回显；回存不改动，点「更换」才覆盖。"}</p>
				<div>
					<button className="plink" onClick={closeForm}>取消</button>
					<button className="primary" onClick={save} disabled={saving || !form.draft.name.trim()}>{saving ? "保存中…" : "保存"}</button>
				</div>
			</div>
		</Modal>}
	</section>;
}
