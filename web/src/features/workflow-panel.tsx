// WorkflowPanel.tsx — D-3 流程编排器（表单式）：阶段/角色/闸门/流转图可视化编辑。
//   锚点纪律：picked（入口）/done（审查终态）/deployed（发布终态）是系统能力绑定点，不可删除/重命名。
//   保存 PUT /workflow（admin），结构校验失败 400 原样显示。
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";

interface StageCfg { role?: string; auto?: boolean; gate?: string | null; [k: string]: unknown }
interface Flows { next?: Record<string, string[]>; prev?: Record<string, string[]> }
interface WorkflowCfg { [stage: string]: StageCfg }
interface Payload { stages: string[]; workflow: WorkflowCfg & { flows?: Flows }; builtin: Record<string, StageCfg> }

const ANCHORS = ["picked", "done", "deployed"];
const GATES = ["", "human", "review-pass", "test-pass"];
const ROLES = ["analyst", "developer", "fe-developer", "reviewer", "tester", "ops", "riskbot", ""];

export function WorkflowPanel({ onError }: { onError: (m: string, level?: any, action?: any) => void }) {
  const [stages, setStages] = useState<string[]>([]);
  const [cfg, setCfg] = useState<WorkflowCfg>({});
  const [flows, setFlows] = useState<Flows>({});
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<Payload>("/workflow").then((d) => {
      const wf = { ...d.workflow } as WorkflowCfg & { flows?: Flows };
      const fl = wf.flows ?? {};
      delete (wf as any).flows;
      setStages(Object.keys(wf));
      setCfg(wf);
      setFlows(fl);
    }).catch((e: any) => onError(String(e?.message ?? e)));
  }, []);

  const validate = (): string | null => {
    for (const a of ANCHORS) if (!stages.includes(a)) return `缺少系统锚点阶段 ${a}（picked=入口 / done=审查终态 / deployed=发布终态，不可删除）`;
    for (const [from, targets] of Object.entries(flows.next ?? {})) {
      for (const t of targets) if (!stages.includes(t)) return `流转 next.${from} → ${t}：目标阶段 ${t} 不存在`;
    }
    for (const [from, targets] of Object.entries(flows.prev ?? {})) {
      for (const t of targets) if (!stages.includes(t)) return `流转 prev.${from} → ${t}：目标阶段 ${t} 不存在`;
    }
    // 每个阶段必须有 next 条目（状态机全键覆盖）
    for (const s of stages) if (!(flows.next?.[s])) return `阶段 ${s} 缺少 next 流转定义`;
    return null;
  };

  const save = async () => {
    const err = validate();
    if (err) return onError(err);
    setBusy(true);
    try {
      await api("/workflow", { ...cfg, flows }, { method: "PUT" });
      onError("流程配置已保存并生效", "info");
      setDirty(false);
    } catch (e: any) { onError(String(e?.message ?? e)); }
    finally { setBusy(false); }
  };

  const addStage = () => {
    const id = prompt("新阶段 id（字母数字，如 design / self-test）:");
    if (!id) return;
    if (!/^[a-z][a-z0-9-]*$/.test(id)) return onError("id 只允许小写字母数字-，字母开头");
    if (stages.includes(id)) return onError(`阶段 ${id} 已存在`);
    setStages([...stages, id]);
    setCfg({ ...cfg, [id]: { role: "developer", auto: false } });
    // 默认流转：接在 deployed 前（最后一个非锚点尾之后）——用户可在流转图编辑里调整
    setFlows((f) => {
      const next = { ...(f.next ?? {}) };
      const prev = { ...(f.prev ?? {}) };
      // 找到当前流向 deployed 的阶段，把它改为流向新阶段，新阶段流向 deployed
      for (const [k, v] of Object.entries(next)) {
        const i = v.indexOf("deployed");
        if (i >= 0) { v[i] = id; next[k] = v; }
      }
      next[id] = ["deployed"];
      prev[id] = Object.keys(next).filter((k) => next[k].includes(id));
      return { next, prev };
    });
    setDirty(true);
  };

  const removeStage = (id: string) => {
    if (ANCHORS.includes(id)) return onError(`锚点阶段 ${id} 不可删除`);
    setStages(stages.filter((s) => s !== id));
    const { [id]: _c, ...rest } = cfg;
    setCfg(rest);
    setFlows((f) => {
      const next: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(f.next ?? {})) {
        if (k === id) continue;
        next[k] = v.includes(id) ? [...v.filter((x) => x !== id), "deployed"] : v; // 被删阶段的下游接到 deployed
      }
      const prev: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(f.prev ?? {})) {
        if (k === id) continue;
        prev[k] = v.filter((x) => x !== id);
      }
      return { next, prev };
    });
    setDirty(true);
  };

  const updateStage = (id: string, patch: Partial<StageCfg>) => {
    setCfg({ ...cfg, [id]: { ...cfg[id], ...patch } });
    setDirty(true);
  };

  const flowRows = useMemo(() => stages.map((s) => ({ from: s, next: flows.next?.[s] ?? [], prev: flows.prev?.[s] ?? [] })), [stages, flows]);

  const setFlow = (dir: "next" | "prev", from: string, targets: string[]) => {
    setFlows((f) => ({ ...f, [dir]: { ...(f[dir] ?? {}), [from]: targets } }));
    setDirty(true);
  };

  return <div className="page-inner">
    <p className="page-desc">
      工单流程编排：每个阶段绑定角色/闸门/自动性，流转图定义阶段先后与回退路径。
      <strong> 锚点阶段（picked=入口 / done=审查 / deployed=发布）不可删除</strong>——系统能力（云效同步/发布/复盘）绑定其上。
      保存后新工单立即按新流程执行。
    </p>

    <div className="wf-stage-list">
      <div className="wf-head">
        <strong>阶段</strong>
        <button onClick={addStage}>+ 添加阶段</button>
      </div>
      {stages.map((s, i) => {
        const c = cfg[s] ?? {};
        return <div className="wf-stage-row" key={s}>
          <span className="wf-seq">{i + 1}</span>
          <code className="wf-id">{s}{ANCHORS.includes(s) && <em title="系统能力绑定点">锚点</em>}</code>
          <select value={c.role ?? ""} onChange={(e) => updateStage(s, { role: e.target.value || undefined })} title="执行角色">
            {ROLES.map((r) => <option key={r} value={r}>{r || "（无角色·人工闸）"}</option>)}
          </select>
          <label className="wf-auto"><input type="checkbox" checked={Boolean(c.auto)} onChange={(e) => updateStage(s, { auto: e.target.checked })} />自动</label>
          <select value={c.gate ?? ""} onChange={(e) => updateStage(s, { gate: e.target.value || null })} title="闸门">
            {GATES.map((g) => <option key={g} value={g}>{g || "（无闸门）"}</option>)}
          </select>
          <button className="wf-del" onClick={() => removeStage(s)} title={ANCHORS.includes(s) ? "锚点不可删除" : "删除阶段"} disabled={ANCHORS.includes(s)}>删</button>
        </div>;
      })}
    </div>

    <div className="wf-flow-list">
      <strong>流转图（next=正向 / prev=回退；多目标用逗号分隔）</strong>
      <table className="wf-flow-table">
        <thead><tr><th>阶段</th><th>next（正向可去）</th><th>prev（可回退到）</th></tr></thead>
        <tbody>
          {flowRows.map((r) => <tr key={r.from}>
            <td><code>{r.from}</code></td>
            <td><input value={r.next.join(",")} onChange={(e) => setFlow("next", r.from, e.target.value.split(",").map((x) => x.trim()).filter(Boolean))} /></td>
            <td><input value={r.prev.join(",")} onChange={(e) => setFlow("prev", r.from, e.target.value.split(",").map((x) => x.trim()).filter(Boolean))} /></td>
          </tr>)}
        </tbody>
      </table>
    </div>

    <button className="primary wf-save" disabled={busy || !dirty} onClick={save}>{busy ? "保存中…" : dirty ? "保存流程配置" : "已保存"}</button>
  </div>;
}
