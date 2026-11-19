// v8-P2 自 panels.tsx 拆出：skills
import { useEffect, useMemo, useRef, useState } from "react";
import { api, base } from "../api";
import type { Mcp, Provider, Role, Task } from "../ui";
import { uiConfirm, uiPrompt, uiPick } from "../ui";
export function SkillsPanel({ onError }: { onError: (e: string) => void }) {
  const [items, setItems] = useState<{ name: string; description: string; enabled: boolean }[]>([]);
  const refresh = () => api<{ name: string; description: string; enabled: boolean }[]>("/skills").then(setItems).catch((e) => onError(e.message));
  useEffect(() => { refresh(); }, []);
  const toggle = (s2: any) => api("/skills/toggle", { name: s2.name, enabled: !s2.enabled }).then(refresh).catch((e) => onError(e.message));
  return <section className="page"><div className="notice"><span>✦</span><div><b>团队技能库</b><p>来自 pi-workflows/_shared/skills（MR 评审后生效）；启停销毁旧会话，下次召唤生效。</p></div></div><div className="list">{items.map((s) => <article className="row-card" key={s.name}><button className={s.enabled ? "switch on" : "switch"} onClick={() => toggle(s)} aria-label={`${s.name} 开关`}><i/></button><div className="row-body"><div><strong>{s.name}</strong><span className={s.enabled ? "pill ok" : "pill warn"}>{s.enabled ? "已启用" : "已停用"}</span></div><p>{s.description}</p></div></article>)}</div></section>;
}
