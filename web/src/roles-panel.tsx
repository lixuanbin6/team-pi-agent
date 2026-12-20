// RolesPanel — 角色可视化配置（参照 Wa-PiAgent：指定角色 + 指定边界，做成可配置）。
// 编辑 displayName/tools/cwd/model/systemPrompt/bashDenylist，保存即热生效（kernel ROLES 原位替换）。
import { useEffect, useState } from "react";
import { api } from "./api";
import { uiConfirm, type ModelGroup } from "./ui";
import { Modal } from "./components/Modal"; // PLAN-UI-UNIFY 三期：新增/编辑统一弹窗（lock 防丢输入）
import type { ToastLevel } from "./lib";
import "./roles-panel.css";

type RoleCfg = { displayName: string; description?: string; general?: boolean; tools: (string | { name: string; ask?: boolean })[]; cwd: string; readOnly: boolean; model: string; systemPrompt?: string; bashDenylist?: string[] };

const TOOL_PRESETS = ["bash", "read", "write", "edit", "grep", "find", "ls",
	"api_call", "api_login",
	// 阶段三退出裁决：yunxiao_create_task/yunxiao_update_task 写工具已物理删除（写唯一入口 =
	// 批准清单 POST /decisions/:id/approve），preset 不再提供，防运维勾选不存在的工具无声失效
	"yunxiao_call", "yunxiao_list_tools",
	"prd_fetch", "tencent_docs_read", "tencent_docs_create",
	"codegraph_search", "codegraph_context", "codegraph_callers", "codegraph_impact",
	"zai_vision_call", "zai_vision_list", "zread_call", "zread_list_tools", "mem0_search",
	"testlog_search", "testlog_search_trace", "testlog_aggregate", "testlog_list_indices",
	"dbx_call", "dbx_tools"];

export function RolesPanel({ roles, onError, onRefresh }: { roles: Record<string, RoleCfg>; onError: (e: string, level?: ToastLevel) => void; onRefresh: () => void }) {
	const [groups, setGroups] = useState<ModelGroup[]>([]);
	useEffect(() => { api<ModelGroup[]>("/models").then(setGroups).catch(() => {}); }, []);
	const [name, setName] = useState<string>("");
	const [draft, setDraft] = useState<RoleCfg | null>(null);
	const [toolsOpen, setToolsOpen] = useState(false); // 工具 chip 清单（30+）默认折叠
	const thinking = draft?.model.split(":")[1] ?? "high";
	const pick = (k: string) => { setName(k); setDraft({ ...roles[k] }); }; // 选角色即打开编辑弹窗（draft 非空 = 弹窗开）
	const save = async () => {
		if (!name || !draft) return;
		try { await api("/roles/save", { name, role: draft }); onError(`角色 ${name} 已保存（即时生效）`, "info"); onRefresh(); setDraft(null); } // PLAN-UI-UNIFY 三期：保存成功关弹窗
		catch (e: any) { onError(e.message); }
	};
	const del = async () => {
		if (!name) return;
		if (!(await uiConfirm(`删除角色 ${name}？（正在使用该角色的工单将回退默认角色）`, { danger: true }))) return;
		try { await api("/roles/delete", { name }); setName(""); setDraft(null); onRefresh(); } catch (e: any) { onError(e.message); }
	};
	const toggleTool = (t: string) => {
		if (!draft) return;
		setDraft({ ...draft, tools: draft.tools.some((x) => (typeof x === "string" ? x : x.name) === t) ? draft.tools.filter((x) => (typeof x === "string" ? x : x.name) !== t) : [...draft.tools, t] });
	};
	// ponytail: 工具级 ask（Managed Agents always_ask 同款）——点已启用的工具循环 切换 启用→ask→停用
	const cycleTool = (t: string) => {
		if (!draft) return;
		const cur = draft.tools.find((x) => (typeof x === "string" ? x : x.name) === t);
		if (!cur) setDraft({ ...draft, tools: [...draft.tools, t] });
		else if (typeof cur === "string") setDraft({ ...draft, tools: draft.tools.map((x) => (typeof x === "string" && x === t) ? { name: t, ask: true } : x) });
		else setDraft({ ...draft, tools: draft.tools.filter((x) => (typeof x === "string" ? x : x.name) !== t) });
	};
	const toolState = (t: string): "on" | "ask" | "off" => {
		const cur = draft?.tools.find((x) => (typeof x === "string" ? x : x.name) === t);
		if (!cur) return "off";
		return typeof cur === "object" && cur.ask ? "ask" : "on";
	};
	return <section className="page">
		<header className="set-head">
			<strong>角色</strong>
			<span className="set-hint" title="指定角色与边界（工具白名单/工作目录/模型/人设）；保存即热生效，正在运行的会话不受影响，新会话使用新配置">保存即热生效；正在运行的会话不受影响，新会话用新配置</span>
			<div className="set-head-actions">
				<button className="primary" title="新建自定义角色" onClick={() => { setName("my-role"); setDraft({ displayName: "自定义角色", general: false, tools: ["read", "grep", "find", "ls"], cwd: "$repo", readOnly: false, model: "glm-5.2:high", systemPrompt: "" }); }}>＋ 新建角色</button>
			</div>
		</header>
		<div className="set-toolbar">
			<select aria-label="选择角色" className="think-select" value={roles[name] ? name : ""} onChange={(e) => pick(e.target.value)}>
				<option value="">选择角色…</option>
				{Object.keys(roles).map((k) => <option key={k} value={k}>{k} · {roles[k].displayName}</option>)}
			</select>
			{!roles[name] && name && <em className="roles-new">新建：{name}</em>}
			{name && roles[name] && <button title="复制当前角色配置" onClick={() => { const nn = `${name}-copy`; setName(nn); setDraft({ ...roles[name] }); }}>+副本</button>}
			{name && roles[name] && draft && <button className="danger-btn" title="正在使用该角色的工单将回退默认角色" onClick={del}>删除角色</button>}
		</div>
		{draft && <Modal lock title={roles[name] ? `编辑角色 · ${roles[name].displayName || name}` : `新建角色 · ${name || "my-role"}`} onClose={() => setDraft(null)}>
		<div className="role-form">
			<label>角色 key（英文）<input value={name} onChange={(e) => setName(e.target.value.trim())} disabled={roles[name] && !draft} /></label>
			<label>显示名<input value={draft.displayName} onChange={(e) => setDraft({ ...draft, displayName: e.target.value })} /></label>
			<label>职责描述（对话页提示用）<input value={draft.description ?? ""} onChange={(e) => setDraft({ ...draft, description: e.target.value })} placeholder="一句话职责，如：负责架构设计与关键代码交付" /></label>
			<label>模型与思考级别
				<div className="roles-model-row">
					<select value={(draft.model.split(":")[0] ?? "")} onChange={(e) => setDraft({ ...draft, model: `${e.target.value}:${thinking}` })}>
						{groups.flatMap((g) => g.models.map((m) => <option key={`${g.provider}/${m.id}`} value={`${g.provider}/${m.id}`}>{g.provider} · {m.name}</option>))}
						{!groups.some((g) => g.models.some((m) => `${g.provider}/${m.id}` === draft.model.split(":")[0])) && <option value={draft.model.split(":")[0]}>{draft.model.split(":")[0] || "（当前）"}</option>}
					</select>
					<select value={thinking} onChange={(e) => setDraft({ ...draft, model: `${draft.model.split(":")[0]}:${e.target.value}` })} className="roles-thinking">
						{["off", "low", "medium", "high"].map((lv) => <option key={lv} value={lv}>{lv}</option>)}
					</select>
				</div>
			</label>
			<label>工作目录<input value={draft.cwd} onChange={(e) => setDraft({ ...draft, cwd: e.target.value })} placeholder="$repo 或 $worktree 或绝对路径" /></label>
			<label className="chk"><input type="checkbox" checked={draft.readOnly} onChange={(e) => setDraft({ ...draft, readOnly: e.target.checked })} />只读角色（不参与阶段门控）</label>
			<label className="chk"><input type="checkbox" checked={!!draft.general} onChange={(e) => setDraft({ ...draft, general: e.target.checked })} />通用对话角色（不关联工单；会话页「+ 新会话」优先使用）</label>
			<div className="set-field">
				<span>工具边界</span>
				<span className="set-hint" title="点选启停；再点一次 = 每次调用前需确认（ask：调用前弹卡确认）">点选启停；再点一次 = 每次调用前需确认</span>
			</div>
			<button className="ws-add roles-tools-toggle" aria-expanded={toolsOpen} onClick={() => setToolsOpen((o) => !o)}>{toolsOpen ? "收起工具清单" : `已选 ${draft.tools.length} 个 · 展开`}</button>
			{toolsOpen && <div className="tool-chips">{[...new Set([...TOOL_PRESETS, ...draft.tools.map((x) => typeof x === "string" ? x : x.name)])].map((t) => { const st = toolState(t); return <button key={t} className={`tool-chip${st !== "off" ? " on" : ""}${st === "ask" ? " ask" : ""}`} title={st === "ask" ? "每次调用前弹卡确认" : st === "on" ? "已启用（点击改为需确认）" : "未启用"} onClick={() => cycleTool(t)}>{t}{st === "ask" && <em>?</em>}</button>; })}</div>}
			<label>systemPrompt<textarea rows={8} value={draft.systemPrompt ?? ""} onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })} /></label>
			<div className="confirm-btns">
				<button onClick={() => setDraft(null)}>取消</button>
				<button className="primary" title="保存即热生效：正在运行的会话不受影响，新会话使用新配置" onClick={save}>保存</button>
			</div>
		</div>
		</Modal>}
	</section>;
}
