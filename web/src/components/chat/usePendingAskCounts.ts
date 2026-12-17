// usePendingAskCounts — 会话级「待答」计数（B 期·切会话问号）：
// 全量拉 /decisions，过滤 question 形态且 state=pending 的记录，按 origin.session 前缀
// （工单/会话 id，即 `${id}:${role}` 的 id 段）聚合计数。SSE pi:decision 事件触发刷新。
// 供 ConvPanel / ConvsPage 会话列表渲染「?N」角标——切走会话后知道哪里在等你拍板。
import { useCallback, useEffect, useState } from "react";
import { api } from "../../api";
import { onSSE } from "../../lib/sse";

type Row = { id: string; state: string; question?: boolean; origin?: { session?: string } };

export type PendingAskCounts = Record<string, number>; // 会话/工单 id → 待答数

export const sessionPrefix = (session?: string): string => (session ?? "").split(":")[0] ?? "";

export function usePendingAskCounts(enabled = true): PendingAskCounts {
  const [counts, setCounts] = useState<PendingAskCounts>({});
  const reload = useCallback(async () => {
    if (!enabled) return;
    try {
      const { decisions } = await api<{ decisions: Row[] }>("/decisions");
      const next: PendingAskCounts = {};
      for (const d of decisions ?? []) {
        if (d.state !== "pending" || d.question === false) continue;
        const key = sessionPrefix(d.origin?.session);
        if (!key) continue;
        next[key] = (next[key] ?? 0) + 1;
      }
      setCounts(next);
    } catch { /* 拉取失败保留旧计数 */ }
  }, [enabled]);
  useEffect(() => {
    if (!enabled) return;
    void reload();
    const off = onSSE((ev) => { if (ev.type === "pi:decision") void reload(); });
    return off;
  }, [reload, enabled]);
  return counts;
}
