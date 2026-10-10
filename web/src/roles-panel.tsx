// RolesPanel — 角色可视化配置（参照 Wa-PiAgent：指定角色 + 指定边界，做成可配置）。
// 编辑 displayName/tools/cwd/model/systemPrompt/bashDenylist，保存即热生效（kernel ROLES 原位替换）。
import { useEffect, useState } from "react";
import { api } from "./api";
import { uiConfirm } from "./ui";

type RoleCfg = { displayName: string; tools: string[]; cwd: string; readOnly: boolean; model: string; systemPrompt?: string; bashDenylist?: string[] };

const TOOL_PRESETS = ["bash", "read", "write", "edit", "grep", "find", "ls",
	"yunxiao_call", "yunxiao_list_tools", "yunxiao_create_task", "yunxiao_update_task",
	"prd_fetch", "tencent_docs_read", "tencent_docs_create",
	"codegraph_search", "codegraph_context", "codegraph_callers", "codegraph_impact",
	"zai_vision_call", "zai_vision_list", "mem0_search",
	"testlog_search", "testlog_search_trace", "testlog_aggregate", "testlog_list_indices",
	"dbx_call", "dbx_tools"];

export function RolesPanel({ roles, onError, onRefresh }: { roles: Record<string, RoleCfg>; onError: (e: string) => void; onRefresh: () => void }) {
	const [groups, setGroups] = useState<ModelGroup[]>([]);
	useEffect(() => { api<ModelGroup[]>("/models").then(setGroups).catch(() => {}); }, []);
	const [name, setName] = useState<string>("");
	const [draft, setDraft] = useState<RoleCfg | null>(null);
	const thinking = draft?.model.split(":")[1] ?? "high";
	const pick = (k: string) => { setName(k); setDraft({ ...roles[k] }); };
	const save = async () => {
		if (!name || !draft) return;
		try { await api("/roles/save", { name, role: draft }); onError(`角色 ${name} 已保存（即时生效）`, "info"); onRefresh(); }
		catch (e: any) { onError(e.message); }
	};
	const del = async () => {
		if (!name) return;
		if (!(await uiConfirm(`删除角色 ${name}？（正在使用该角色的工单将回退默认角色）`, { danger: true }))) return;
		try { await api("/roles/delete", { name }); setName(""); setDraft(null); onRefresh(); } catch (e: any) { onError(e.message); }
	};
	const toggleTool = (t: string) => {
		if (!draft) return;
		setDraft({ ...draft, tools: draft.tools.includes(t) ? draft.tools.filter((x) => x !== t) : [...draft.tools, t] });
	};
	return <section className="page">
		<div className="notice"><span>◉</span><div><b>角色配置</b><p>指定角色与边界（工具白名单/工作目录/模型/人设）。保存即热生效，正在运行的会话不受影响，新会话使用新配置。</p></div></div>
		<div className="create-bar">
			<select aria-label="选择角色" className="think-select" value={roles[name] ? name : ""} onChange={(e) => pick(e.target.value)}>
				<option value="">选择角色…</option>
				{Object.keys(roles).map((k) => <option key={k} value={k}>{k} · {roles[k].displayName}</option>)}
			</select>
			{!roles[name] && name && <em style={{ alignSelf: "center", fontSize: 12, color: "var(--info)" }}>新建：{name}</em>}
			<button className="ws-add" title="新建自定义角色" onClick={() => { setName("my-role"); setDraft({ displayName: "自定义角色", tools: ["read", "grep", "find", "ls"], cwd: "$repo", readOnly: false, model: "glm-5.2:high", systemPrompt: "" }); }}>＋ 新建角色</button>
			{name && roles[name] && <button className="ws-add" title="复制当前角色配置" onClick={() => { const nn = `${name}-copy`; setName(nn); setDraft({ ...roles[name] }); }}>+副本</button>}
			{name && roles[name] && draft && <button className="ws-add" title="删除角色" onClick={del}>×</button>}
		</div>
		{draft && <div className="role-form">
			<label>角色 key（英文）<input value={name} onChange={(e) => setName(e.target.value.trim())} disabled={roles[name] && !draft} /></label>
			<label>显示名<input value={draft.displayName} onChange={(e) => setDraft({ ...draft, displayName: e.target.value })} /></label>
			<label>模型与思考级别
				<div style={{ display: "flex", gap: 8 }}>
					<select value={(draft.model.split(":")[0] ?? "")} onChange={(e) => setDraft({ ...draft, model: `${e.target.value}:${thinking}` })}>
						{groups.flatMap((g) => g.models.map((m) => <option key={`${g.provider}/${m.id}`} value={`${g.provider}/${m.id}`}>{g.provider} · {m.name}</option>))}
						{!groups.some((g) => g.models.some((m) => `${g.provider}/${m.id}` === draft.model.split(":")[0])) && <option value={draft.model.split(":")[0]}>{draft.model.split(":")[0] || "（当前）"}</option>}
					</select>
					<select value={thinking} onChange={(e) => setDraft({ ...draft, model: `${draft.model.split(":")[0]}:${e.target.value}` })} style={{ maxWidth: 120 }}>
						{["off", "low", "medium", "high"].map((lv) => <option key={lv} value={lv}>{lv}</option>)}
					</select>
				</div>
			</label>
			<label>工作目录<input value={draft.cwd} onChange={(e) => setDraft({ ...draft, cwd: e.target.value })} placeholder="$repo 或 $worktree 或绝对路径" /></label>
			<label className="chk"><input type="checkbox" checked={draft.readOnly} onChange={(e) => setDraft({ ...draft, readOnly: e.target.checked })} />只读角色（不参与阶段门控）</label>
			<label>工具边界（点选启停）</label>
			<div className="tool-chips">{[...new Set([...TOOL_PRESETS, ...draft.tools])].map((t) => <button key={t} className={draft.tools.includes(t) ? "tool-chip on" : "tool-chip"} onClick={() => toggleTool(t)}>{t}</button>)}</div>
			<label>systemPrompt<textarea rows={8} value={draft.systemPrompt ?? ""} onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })} /></label>
			<button className="primary" onClick={save}>保存（热生效）</button>
		</div>}
	</section>;
}
