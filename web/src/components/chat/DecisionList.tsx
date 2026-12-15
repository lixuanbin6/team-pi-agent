// DecisionList.tsx — 待确认决策列表面板（统一决策阶段二·任务 6）
// DecisionList：纯渲染组件（items 进、onOpen 出，排序在组件内做——无 deadline 排最前）
// useDecisionFeed：拉取 + SSE 增量维护的接线 hook（GET /decisions?session=、onSSE 过滤 pi:decision 重拉）
// 前端不做第二份状态逻辑：state/label 一律消费后端推导结果
import { useCallback, useEffect, useState } from "react";
import { api } from "../../api";
import { onSSE } from "../../lib/sse";

export interface DecisionListItem {
  id: string;
  state: string;
  label: string;
  deadlineAt?: number;
  summary?: string;
  origin?: { task?: string; session?: string; step?: string };
}

export function DecisionList({ items, onOpen }: { items: DecisionListItem[]; onOpen?: (id: string) => void }) {
  const sorted = [...items].sort((a, b) => {
    const av = typeof a.deadlineAt === "number" && Number.isFinite(a.deadlineAt) ? a.deadlineAt : Number.NEGATIVE_INFINITY;
    const bv = typeof b.deadlineAt === "number" && Number.isFinite(b.deadlineAt) ? b.deadlineAt : Number.NEGATIVE_INFINITY;
    return av - bv;
  });
  return (
    <ul className="decision-list">
      {sorted.map((d) => (
        <li key={d.id} data-id={d.id} className={`decision-row state-${d.state}`} onClick={() => onOpen?.(d.id)}>
          <span className="decision-badge">{d.label}</span>
          <span className="decision-summary">{d.summary || d.id}</span>
        </li>
      ))}
      {sorted.length === 0 && <li className="decision-empty" data-id="empty">暂无待确认事项</li>}
    </ul>
  );
}

/** 拉取 + pi:decision 增量维护（sessionKey 缺省 = 全部待确认） */
export function useDecisionFeed(sessionKey?: string) {
  const [items, setItems] = useState<DecisionListItem[]>([]);
  const load = useCallback(() => {
    const q = sessionKey ? `?session=${encodeURIComponent(sessionKey)}` : "";
    api<{ decisions: DecisionListItem[] }>(`/decisions${q}`)
      .then((r) => setItems(r.decisions ?? []))
      .catch(() => {});
  }, [sessionKey]);
  useEffect(() => {
    load();
    const off = onSSE((ev: any) => { if (ev?.type === "pi:decision") load(); });
    return () => { off(); };
  }, [load]);
  return { items, reload: load };
}
