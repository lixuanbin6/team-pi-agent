// v8-P2 自 panels.tsx 拆出：schedule；治理批次2（F2-1）：cron 人话翻译/once 徽标/失败可见/单操作列/表单错误内联展示
import { useEffect, useState } from "react";
import { api, base, authHeaders } from "../api";
import type { ExecRecord, Role, Task } from "../ui";
import { uiConfirm, } from "../ui";
import { Modal } from "../components/Modal"; // PLAN-UI-UNIFY 三期：新增/编辑统一弹窗（lock 防丢输入）
import { cronToText } from "./cron-text";
import "./schedule.css"; // 设置中心分区页私有样式（公共骨架见 style.css「设置中心分区页公共样式」）

// F3（任务 2.1）：任务行「最近执行」展开——schedule-history.jsonl 逐次记录（与 history 失败台账互补：带起止时间/计划触发点/补跑标记）
const ExecList = ({ name, execs }: { name: string; execs: ExecRecord[] }) => {
  const recs = execs.filter((e) => e.task === name).slice(0, 8);
  if (!recs.length) return null;
  return <details><summary>最近执行 {recs.length} 条</summary>{recs.map((e, i) => <details key={i}><summary>{e.ok ? "✓" : "✕"}{e.catchUp ? "〔补跑〕" : ""} {new Date(e.startedAt).toLocaleString()}{e.error ? ` · ${e.error.slice(0, 60)}` : ""}</summary><pre>{`计划: ${new Date(e.plannedAt).toLocaleString()}\n结束: ${new Date(e.endedAt).toLocaleString()}${e.error ? `\n错误: ${e.error}` : ""}`}</pre></details>)}</details>;
};
export function Schedule({ roles, onError }: { roles: Record<string, Role>; onError: (e: string) => void }) {
  const [tasks, setTasks] = useState<Record<string, Task>>({}); const [running, setRunning] = useState("");
  const [openPrompt, setOpenPrompt] = useState<Record<string, true>>({}); // 视觉紧凑化：prompt 点按展开（默认两行截断）
  const [saving, setSaving] = useState(false); // 第二批任务3：表单保存提交中（禁用按钮防双击）
  const [formErr, setFormErr] = useState(""); // 治理批次2：后端 400 的人话错误（如 cron 深度校验）内联展示
  const [toggling, setToggling] = useState<Record<string, true>>({}); // 第二批任务3：开关请求进行中（防连点）
  const [execs, setExecs] = useState<ExecRecord[]>([]); // F3：逐次执行记录（页面「最近执行」）
  const [targets, setTargets] = useState<{ id: string; name: string; enabled: boolean }[]>([]); // 推送目标（频道页维护，此处多选）
  const [form, setForm] = useState<{ mode?: "add" | "edit"; name: string; cron: string; role: string; prompt: string; enabled: boolean; title?: string; assignee?: string; planStart?: string; planEnd?: string; status?: string; notifyTargets?: string[] } | null>(null);
  // F3：任务列表（含 nextRunAt）+ 最近执行记录；执行记录拉取失败静默（辅助信息，不打断主列表）
  const refresh = () => { api<Record<string, Task>>("/schedule").then(setTasks).catch((e) => onError(e.message)); api<ExecRecord[]>("/schedule/history?limit=50").then(setExecs).catch(() => {}); api<{ targets: { id: string; name: string; enabled: boolean }[] }>("/notify-targets").then((d) => setTargets(d.targets ?? [])).catch(() => {}); };
  useEffect(() => { refresh(); }, []);
  // 第二批任务3：开关乐观更新——点击立即变，失败回滚（以服务端为准）并 toast
  const toggle = (t: Task) => {
    if (toggling[t.name]) return;
    const next = !t.enabled;
    setTasks((ts) => ({ ...ts, [t.name]: { ...ts[t.name], enabled: next } }));
    setToggling((s) => ({ ...s, [t.name]: true }));
    api("/schedule/toggle", { name: t.name, enabled: next })
      .then(() => refresh())
      .catch((e: any) => { onError(`${t.name} 切换失败：${e.message}（已回滚）`); return refresh(); })
      .finally(() => setToggling((s) => { const { [t.name]: _drop, ...rest } = s; return rest; }));
  };
  const run = async (t: Task) => { setRunning(t.name); try { await api("/schedule/run", { name: t.name }); await refresh(); } catch (e: any) { onError(e.message); } finally { setRunning(""); } };
  const del = async (t: Task) => { if (await uiConfirm(`删除任务 ${t.name}？`, { danger: true })) fetch(`${base}/schedule`, { method: "DELETE", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify({ name: t.name }) }).then(refresh).catch((e) => onError(e.message)); };
  // 治理批次2：后端 400 人话错误（cron 深度校验）不再只走 toast——内联展示在表单里，改完即见
  const save = async () => { if (!form || saving) return; setSaving(true); setFormErr(""); try { await api("/schedule", { ...form, notifyTargets: form.notifyTargets ?? [] }); setForm(null); refresh(); } catch (e: any) { setFormErr(e.message); } finally { setSaving(false); } };
  const toggleTarget = (id: string) => { if (!form) return; const on = form.notifyTargets?.includes(id); setForm({ ...form, notifyTargets: on ? (form.notifyTargets ?? []).filter((x) => x !== id) : [...(form.notifyTargets ?? []), id] }); };
  const openForm = (t: Task | null) => { setFormErr(""); setForm(t ? { mode: "edit", name: t.name, cron: t.cron, role: t.role, prompt: t.prompt, enabled: t.enabled, title: t.title, assignee: t.assignee, planStart: t.planStart, planEnd: t.planEnd, status: t.status, notifyTargets: t.notifyTargets ?? [] } : { mode: "add", name: "", cron: "*/30 * * * *", role: "ops", prompt: "", enabled: true, notifyTargets: [] }); };
  const togglePrompt = (name: string) => setOpenPrompt((s) => { const { [name]: _drop, ...rest } = s; return s[name] ? rest : { ...s, [name]: true }; });
  // 视觉紧凑化：统计并入页头 hint（原三大卡占半屏）；「上次成功」改语义为最近一次成功运行时间
  const list = Object.values(tasks);
  const enabledCount = list.filter((t) => t.enabled).length;
  const lastOkAt = list.filter((t) => t.lastRun?.ok).map((t) => new Date(t.lastRun!.at).getTime()).sort((a, b) => b - a)[0];
  const statHint = `${list.length} 个任务 · ${enabledCount} 启用中${lastOkAt ? ` · 上次成功：${new Date(lastOkAt).toLocaleString()}` : ""}`;
  return <section className="page sched-page">
    <header className="set-head">
      <strong>定时任务</strong>
      <span className="set-hint" title="按 cron 计划自动执行；「上次成功」= 最近一次成功运行时间">{statHint}</span>
      <div className="set-head-actions"><button className="primary" onClick={() => openForm(null)}>+ 新建任务</button></div>
    </header>
    {form && <Modal lock title={form.mode === "edit" ? `编辑定时任务 · ${form.name}` : "新增定时任务"} onClose={() => setForm(null)}>
      <div className="sched-form">
      {/* set-field：label 上置（原只有 placeholder，字段含义靠猜）；技术细节（cron 写法/prompt 含义）进 title 不占版面 */}
      <label className="set-field"><span>任务名</span><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })}/></label>
      <label className="set-field"><span>标题（可选）</span><input value={form.title ?? ""} onChange={(e) => setForm({ ...form, title: e.target.value })}/></label>
      <label className="set-field"><span>负责人（可选）</span><input value={form.assignee ?? ""} onChange={(e) => setForm({ ...form, assignee: e.target.value })}/></label>
      <label className="set-field"><span>执行周期<span className="set-hint" title="cron 表达式：*/30 * * * * 每 30 分钟 · 0 9 * * 1-5 工作日早 9 点；保存时后端做深度校验">cron 表达式</span></span><input placeholder="*/30 * * * *" title="cron 五段表达式，如 */30 * * * *（每 30 分钟）" value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })}/></label>
      <label className="set-field"><span>计划开始</span><input type="date" value={form.planStart ?? ""} onChange={(e) => setForm({ ...form, planStart: e.target.value })}/></label>
      <label className="set-field"><span>计划完成</span><input type="date" value={form.planEnd ?? ""} onChange={(e) => setForm({ ...form, planEnd: e.target.value })}/></label>
      <label className="set-field"><span>状态</span><select value={form.status ?? ""} onChange={(e) => setForm({ ...form, status: e.target.value })}><option value="">未设置</option><option value="未开始">未开始</option><option value="进行中">进行中</option><option value="已完成">已完成</option><option value="已阻塞">已阻塞</option></select></label>
      <label className="set-field"><span>执行角色</span><select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>{Object.entries(roles).map(([k, v]) => <option key={k} value={k}>{v.displayName}</option>)}</select></label>
      <div className="set-field"><span>推送目标<span className="set-hint" title="巡检报告与失败告警推到哪些企微群；可多选。不选 = 走全局兑底（频道页配置）">可多选；不选走全局兑底</span></span>
        <div className="sched-targets">{targets.length ? targets.map((t) => { const on = form.notifyTargets?.includes(t.id); const off = !t.enabled; return <button type="button" key={t.id} className={on ? "sched-target on" : off ? "sched-target sched-target-off" : "sched-target"} title={off ? "已停用：不可选；启用后任务恢复推送到它" : undefined} disabled={off} onClick={() => toggleTarget(t.id)}>{t.name}{on ? " ✓" : ""}{off ? "（已停用）" : ""}</button>; }) : <span className="set-hint">暂无推送目标——先在「频道」页新增，或留空走全局兑底</span>}</div>
      </div>
      <label className="set-field"><span>任务提示词<span className="set-hint" title="prompt：到达执行时间后交给所选角色执行的完整指令">到点交给角色执行的指令</span></span><textarea placeholder="到达执行时间后交给角色执行的指令…" value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })}/></label>
      <div className="confirm-btns">
        <button onClick={() => setForm(null)}>取消</button>
        <button className="primary" onClick={save} disabled={!form.name || !form.cron || !form.prompt || saving}>{saving ? "保存中…" : "保存"}</button>
      </div>
      {formErr && <p className="form-err" role="alert">{formErr}</p>}
      </div>
    </Modal>}
{!Object.keys(tasks).length && <div className="set-empty">
  <i aria-hidden="true">⏰</i>
  <strong>还没有定时任务</strong>
  <p>点上方「+ 新建任务」，让角色按 cron 计划自动干活。</p>
</div>}
{Object.keys(tasks).length > 0 && <div className="sched-table-head"><span>任务</span><span>负责人</span><span>计划</span><span>状态</span></div>}
<div className="list">{Object.values(tasks).map((t) => <article className="row-card" key={t.name}><button className={t.enabled ? "switch on" : "switch"} disabled={!!toggling[t.name]} onClick={() => toggle(t)} aria-label={`${t.name} 开关`}><i/></button><div className="row-body"><div><strong>{t.name}</strong>{t.title && <span title={t.title}> · {t.title}</span>}<span className="pill">{roles[t.role]?.displayName ?? t.role}</span>
{/* F2-1：once 任务徽标替代 cron；普通任务展示人话翻译（悬停看原文），复杂形态回原文 */}
{t.once ? <span className="pill sched-once" title="一次性：下次巡检即执行一次，跑完自动停用">一次性</span> : <code className="sched-cron" title={t.cron}>{cronToText(t.cron) ?? t.cron}</code>}
{/* F3：下次触发时间（禁用/once/非法 cron 时后端回 null，不显示） */}
{t.nextRunAt && <span className="pill sched-next" title="下次触发时间">下次：{new Date(t.nextRunAt).toLocaleString()}</span>}
{t.notifyTargets?.length ? <span className="pill sched-next" title={`推送目标：${targets.filter((x) => t.notifyTargets!.includes(x.id)).map((x) => x.name).join("、") || "（目标已删，回退全局兑底）"}`}>推送 {t.notifyTargets.length} 个目标</span> : null}
{/* F2-1：失败可见——history 最近一条（或 lastRun）ok=false 时卡片亮 danger 提示，悬停看失败回复 */}
{(t.history?.[0] ?? t.lastRun)?.ok === false && <span className="pill danger sched-fail" title={(t.history?.[0] ?? t.lastRun)?.reply}>上次运行失败</span>}</div>
{/* 治理批次2（行内减噪）：行内一律只读——首格占位对齐表头任务列；负责人/状态文本 + 「计划 开始 → 完成」一行（有值才显示）；点行尾「编辑」进表单才出现日期控件等可编辑字段 */}
<div className="sched-meta sched-meta-ro">
  {/* 视觉紧凑化：空值一律不渲染占位（原「--」补位）；计划仅在起止齐全时展示，单边值收进编辑表单 */}
  <span aria-hidden="true"/>
  <span className="sm-cell sm-assignee" title={t.assignee ? `负责人：${t.assignee}` : undefined}>{t.assignee || ""}</span>
  <span className="sm-cell sm-plan">{t.planStart && t.planEnd && <span title="计划起止（点「编辑」修改）">计划 {t.planStart} → {t.planEnd}</span>}</span>
  <span className={`sm-cell${t.status === "已完成" ? " st-done" : t.status === "进行中" ? " st-doing" : t.status === "已阻塞" ? " st-block" : ""}`} title={t.status ? `状态：${t.status}` : undefined}>{t.status || ""}</span>
</div>
{/* prompt 两行截断（line-clamp），完整内容进 title + 点按/回车展开 */}
<p className={`sched-prompt${openPrompt[t.name] ? " sched-prompt-open" : ""}`} title={t.prompt} role="button" aria-expanded={!!openPrompt[t.name]} tabIndex={0} onClick={() => togglePrompt(t.name)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); togglePrompt(t.name); } }}>{t.prompt}</p>{t.lastRun && <details><summary>{t.lastRun.ok ? "✓" : "✕"} 上次运行 {new Date(t.lastRun.at).toLocaleString()}</summary><pre>{t.lastRun.reply}</pre></details>}
{!!t.history?.length && <details><summary>历史 {t.history.length} 条</summary>{t.history.map((h, i) => <details key={i}><summary>{h.ok ? "✓" : "✕"}{h.catchUp ? "〔补跑〕" : ""} {new Date(h.at).toLocaleString()}</summary><pre>{h.reply}</pre></details>)}</details>}
<ExecList name={t.name} execs={execs} /></div>{/* 视觉紧凑化：动作改行内横排（.plink 安静链接 + .danger-btn 软底，删除保留 uiConfirm 二次确认） */}<div className="row-actions"><button className="plink" onClick={() => run(t)} disabled={running === t.name}>{running === t.name ? "运行中" : "立即运行"}</button><button className="plink" onClick={() => openForm(t)}>编辑</button><button className="danger-btn" onClick={() => del(t)}>删除</button></div></article>)}</div></section>;
}

// 项目记忆页（mem0；设计见 docs/DESIGN-MEMORY.md）：配置卡 + 记忆库（手动添加/搜索/分类/详情/分页/删除）
// 原三大统计卡（.stats/.Stat）已删：统计并入页头 .set-hint，语义见 statHint
