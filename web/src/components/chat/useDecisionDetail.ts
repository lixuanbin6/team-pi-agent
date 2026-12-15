// useDecisionDetail.ts — 批准清单接线 hook（统一决策阶段三·任务 3）
// ask.recordId 存在时拉 GET /decisions/:id 投影详情（items 摘要/approved/state）给 AskCard；
// onApprove → POST /decisions/:id/approve {by: 当前登录 operator 名, itemIds}——
// 后端在路由内 assignAccountId 幂等映射为账号编号再核验名单，前端不做任何账号逻辑；
// pi:decision 事件（同 id）重拉 → 批准后与批次进度实时刷新（feed 由 useDecisionFeed 消费同一事件流）；
// 非 2xx 的后端 error（403 名单外原因文案等）透传 approveError 给卡片展示。错误不吞、不重试。
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { onSSE } from "../../lib/sse";
import { useAuth, authName } from "../../stores/auth";
import type { AskCardDetail } from "./AskCard";

/** 详情投影：record 展开太宽，AskCard 只消费 id/state/approved/items 摘要 */
function project(r: any): AskCardDetail {
  return {
    id: r.id,
    state: typeof r.state === "string" ? r.state : undefined,
    approved: Boolean(r.approval),
    items: Array.isArray(r.items)
      ? r.items.map((x: any) => {
          const base = { itemId: x.itemId, kind: x.kind, title: x.title, status: x.status, externalRef: x.externalRef, note: x.note };
          if (x.kind === "gitlab.merge_request" && x.payload && typeof x.payload === "object") {
            const p = x.payload;
            return { ...base, payloadHint: { source: p.source, target: p.target, files: Array.isArray(p.files) ? p.files : [], filesTotal: p.filesTotal, commits: Array.isArray(p.commits) ? p.commits : [] } };
          }
          return base;
        })
      : [],
  };
}

export function useDecisionDetail(recordId?: string) {
  const [detail, setDetail] = useState<AskCardDetail | null>(null);
  const [approveError, setApproveError] = useState("");
  const operator = useAuth((s) => s.operator);
  const ridRef = useRef(recordId);
  ridRef.current = recordId; // 批准回调与 SSE 回调里取最新 recordId（换卡不串台）
  const load = useCallback(() => {
    const rid = ridRef.current;
    if (!rid) { setDetail(null); return; }
    api<unknown>(`/decisions/${encodeURIComponent(rid)}`)
      .then((r) => { if (ridRef.current === rid) setDetail(project(r)); }) // 已换卡：旧响应丢弃
      .catch(() => { if (ridRef.current === rid) setDetail(null); });
  }, []);
  useEffect(() => {
    setDetail(null);
    setApproveError("");
    load();
    // 只对同 id 的 pi:decision 重拉（逐项 setItemStatus 均发事件 → 进度实时）；无 recordId 订阅无害（load 直接返回）
    const off = onSSE((ev: any) => { if (ev?.type === "pi:decision" && ridRef.current && ev?.id === ridRef.current) load(); });
    return () => { off(); };
  }, [recordId, load]);
  const approve = useCallback(async (itemIds: string[]) => {
    const rid = ridRef.current;
    if (!rid) return;
    try {
      await api<{ approved: boolean; run: string }>(`/decisions/${encodeURIComponent(rid)}/approve`, {
        by: operator || authName(), // 当前登录 operator 名；单人模式（鉴权关）为空由后端 400 报文案
        itemIds,
      });
      setApproveError("");
      load(); // 详情刷新（approved/approved 态）；列表 feed 由 pi:decision 事件驱动 useDecisionFeed 重拉
    } catch (e) {
      setApproveError((e as Error)?.message || "批准失败"); // api() 把后端 error 原文放 message → 403 文案透传
    }
  }, [operator, load]);
  return { detail, approveError, approve };
}
