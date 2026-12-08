// v8-P2 自 panels.tsx 拆出：skills
import { useEffect, useMemo, useRef, useState } from "react";
import { api, base } from "../api";
import type { Mcp, Provider, Role, Task } from "../ui";
import { uiConfirm, uiPrompt, uiPick } from "../ui";
export function SkillsPanel({ onError }: { onError: (e: string) => void }) {
  const [items, setItems] = useState<{ name: string; description: string; enabled: boolean }[]>([]);
  const [toggling, setToggling] = useState<Record<string, true>>({}); // 第二批任务3：开关请求进行中（防连点）
  const refresh = () => api<{ name: string; description: string; enabled: boolean }[]>("/skills").then(setItems).catch((e) => onError(e.message));
  useEffect(() => { refresh(); }, []);
  // 第二批任务3：开关乐观更新——点击立即变，失败回滚（以服务端为准）并 toast
  const toggle = (s2: { name: string; enabled: boolean }) => {
    if (toggling[s2.name]) return;
    const next = !s2.enabled;
    setItems((xs) => xs.map((x) => (x.name === s2.name ? { ...x, enabled: next } : x)));
    setToggling((s) => ({ ...s, [s2.name]: true }));
    api("/skills/toggle", { name: s2.name, enabled: next })
      .then(() => refresh())
      .catch((e: any) => { onError(`${s2.name} 切换失败：${e.message}（已回滚）`); return refresh(); })
      .finally(() => setToggling((s) => { const { [s2.name]: _drop, ...rest } = s; return rest; }));
  };
  return <section className="page"><div className="notice"><span>✦</span><div><b>团队技能库</b><p>来自 pi-workflows/_shared/skills（MR 评审后生效）；启停销毁旧会话，下次召唤生效。</p></div></div><div className="list">{items.map((s) => <article className="row-card" key={s.name}><button className={s.enabled ? "switch on" : "switch"} disabled={!!toggling[s.name]} onClick={() => toggle(s)} aria-label={`${s.name} 开关`}><i/></button><div className="row-body"><div><strong>{s.name}</strong><span className={s.enabled ? "pill ok" : "pill warn"}>{s.enabled ? "已启用" : "已停用"}</span></div><p>{s.description}</p></div></article>)}</div></section>;
}
