// DecisionList.tsx — 待确认决策列表面板（统一决策阶段二·任务 6；阶段三·任务 3 增补批次进度）
// DecisionList：纯渲染组件（items 进、onOpen 出，排序在组件内做——无 deadline 排最前；
// 行内可选 progress 由页面/hook 聚合传入 → done x/y 等宽字体）
// useDecisionFeed：拉取 + SSE 增量维护的接线 hook（GET /decisions?session=、onSSE 过滤 pi:decision 重拉；
// 阶段三：executing/partial 行拉 GET /decisions/:id 聚合进度，重拉时自动刷新 → 批次进度实时可见）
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
  question?: boolean; // 新版投影直接给出形态；旧投影需从详情判定
  origin?: { task?: string; session?: string; step?: string };
  /** 阶段三：批次进度（executing/partial 行由 useDecisionFeed 聚合注入）→ done x/y 等宽 */
  progress?: { done: number; total: number };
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
          {d.progress && <span className="decision-progress">done {d.progress.done}/{d.progress.total}</span>}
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
      .then(async (r) => {
        const list = r.decisions ?? [];
        // 阶段三：批次进行中（executing/partial）行拉详情聚合进度 done x/y；
        // pi:decision（逐项 setItemStatus 均发事件）触发重拉 → 进度实时刷新；404 等失败行原样保留
        const withProgress = await Promise.all(list.map(async (d) => {
          if (d.state !== "executing" && d.state !== "partial") return d;
          try {
            const det = await api<{ items?: Array<{ status: string }> }>(`/decisions/${encodeURIComponent(d.id)}`);
            const its = Array.isArray(det.items) ? det.items : [];
            if (!its.length) return d;
            return { ...d, progress: { done: its.filter((x) => x.status === "done").length, total: its.length } };
          } catch { return d; }
        }));
        setItems(withProgress);
      })
      .catch(() => {});
  }, [sessionKey]);
  useEffect(() => {
    load();
    const off = onSSE((ev: any) => { if (ev?.type === "pi:decision") load(); });
    return () => { off(); };
  }, [load]);
  return { items, reload: load };
}
