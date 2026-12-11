// v8-P2 自 panels.tsx 拆出：skills；治理批次2（F2-3）：来源标签、遮蔽显式化（开关置灰）、名称/描述过滤
import { useEffect, useMemo, useRef, useState } from "react";
import { api, base } from "../api";
import type { Mcp, Provider, Role, Task } from "../ui";
import { uiConfirm, uiPrompt, uiPick } from "../ui";
type SkillUi = { name: string; description: string; enabled: boolean; path: string; source: string; shadowed: boolean };
const SRC_LABEL: Record<string, string> = { user: "用户级", shared: "共享", project: "项目", agent: "专属" };
export function SkillsPanel({ onError }: { onError: (e: string, level?: any) => void }) {
  const [items, setItems] = useState<SkillUi[]>([]);
  const [q, setQ] = useState("");
  const [toggling, setToggling] = useState<Record<string, true>>({}); // 第二批任务3：开关请求进行中（防连点）
  const refresh = () => api<SkillUi[]>("/skills").then(setItems).catch((e) => onError(e.message));
  useEffect(() => { refresh(); }, []);
  // 第二批任务3：开关乐观更新——点击立即变，失败回滚（以服务端为准）并 toast
  const toggle = (s2: SkillUi) => {
    if (toggling[s2.name] || s2.shadowed) return; // 遮蔽条目按名字开关会误伤生效同名技能 → 置灰不可用
    const next = !s2.enabled;
    setItems((xs) => xs.map((x) => (x.name === s2.name ? { ...x, enabled: next } : x)));
    setToggling((s) => ({ ...s, [s2.name]: true }));
    api("/skills/toggle", { name: s2.name, enabled: next })
      .then(() => refresh())
      .catch((e: any) => { onError(`${s2.name} 切换失败：${e.message}（已回滚）`); return refresh(); })
      .finally(() => setToggling((s) => { const { [s2.name]: _drop, ...rest } = s; return rest; }));
  };
  // 删除 = 移到回收目录（可恢复）：danger 确认 → DELETE /skills {path} → 刷新；被遮蔽条目同样可删（按 path 不按名字）
  const del = (s2: SkillUi) => {
    uiConfirm(`删除技能「${s2.name}」？目录将移到回收目录（~/.pi/trash/skills/），可恢复。`, { danger: true }).then((ok) => {
      if (!ok) return;
      api("/skills", { path: s2.path }, { method: "DELETE" })
        .then(() => { onError(`${s2.name} 已移到回收目录，可恢复`, "info"); refresh(); })
        .catch((e: any) => onError(`${s2.name} 删除失败：${e.message}`));
    });
  };
  const k = q.trim().toLowerCase();
  const shown = useMemo(() => items.filter((s) => !k || s.name.toLowerCase().includes(k) || s.description.toLowerCase().includes(k)), [items, k]);
  return <section className="page">
    <div className="notice"><span>✦</span><div><b>团队技能库</b><p title="技能来自 pi-workflows/_shared/skills（共享，MR 评审后生效）与用户级/项目/专属目录；启停销毁旧会话，下次召唤生效；同名以更高优先级来源生效（专属 > 项目 > 共享 > 用户级）。">启停即时生效；同名技能按来源优先级取一生效。</p></div></div>
    <header className="set-head">
      <strong>技能</strong>
      <span className="set-hint" title="同名技能以更高优先级来源生效：专属 > 项目 > 共享 > 用户级；被遮蔽条目开关置灰，路径悬停条目名可见。">同名取一：专属＞项目＞共享＞用户级</span>
    </header>
    <div className="tool wide"><input aria-label="搜索技能" placeholder="按名称/描述过滤技能…" value={q} onChange={(e) => setQ(e.target.value)}/></div>
    <div className="list">{shown.map((s) => <article className={`row-card${s.shadowed ? " is-shadowed" : ""}`} key={`${s.source}:${s.name}`}>
      <button className={s.enabled ? "switch on" : "switch"} disabled={!!toggling[s.name] || s.shadowed} title={s.shadowed ? "被同名技能遮蔽，开关不可用" : `${SRC_LABEL[s.source] ?? s.source} · ${s.path}`} onClick={() => toggle(s)} aria-label={`${s.name} 开关`}><i/></button>
      <div className="row-body">
        <div><strong title={s.path}>{s.name}</strong>{s.source && <span className={`pill src-${s.source}`}>{SRC_LABEL[s.source] ?? s.source}</span>}<span className={s.enabled ? "pill ok" : "pill warn"}>{s.enabled ? "已启用" : "已停用"}</span></div>
        <p>{s.description}</p>
        {s.shadowed && <p className="shadow-hint">⚠️ 被同名技能遮蔽，未注入</p>}
        {/* 路径不再常驻：收进条目名 title（开关 title 亦有），与 .set-hint「技术细节进 title」一致 */}
      </div>
      <div className="row-actions"><button className="danger-btn" title="移到回收目录，可恢复" onClick={() => del(s)} aria-label={`${s.name} 删除`}>删除</button></div>
    </article>)}
    {items.length > 0 && !shown.length && <p className="mem-empty">没有匹配的技能</p>}
    {!items.length && <div className="set-empty">
      <i aria-hidden="true">✦</i>
      <strong>还没有技能</strong>
      <p>把 SKILL.md 放进用户级 / 共享 / 项目技能目录，刷新后即可在此启停。</p>
    </div>}
    </div></section>;
}
