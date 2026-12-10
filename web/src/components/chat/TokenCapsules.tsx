// TokenCapsules.tsx — U3 上下文胶囊条（对话页顶栏）：本轮输入 / 占用%细进度条 / 缓存率胶囊
// 数据源：/context 的 {tokens, contextWindow, percent, cachePercent?}；stats 未到先占骨架防跳变。
// 缓存率：内核按会话累计口径 cacheRead/(input+cacheRead) 计算（pi-ai Usage 有 cacheRead/cacheWrite 字段）；
// 拿不到数据（新会话无 usage / 旧后端）→ 整胶囊隐藏，绝不显「—」；有值且 <90% 自动转 danger-soft（阈值已内建）。
export type CtxUsage = { tokens: number | null; contextWindow: number; percent: number | null; cachePercent?: number | null };

const fmt = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : `${(n / 1000).toFixed(1)}k`);

export function TokenCapsules({ usage, onEdit }: { usage: CtxUsage | null; onEdit?: () => void }) {
  const ready = !!usage && !!usage.contextWindow;
  const pct = ready ? Math.min(100, Math.max(0, Math.round(usage!.percent ?? (usage!.tokens! / usage!.contextWindow) * 100))) : null;
  const tier = pct != null ? (pct > 80 ? " danger" : pct > 60 ? " warn" : "") : "";
  // 缓存率：/context 回传 cachePercent 即点亮；拿不到（无 usage/旧后端）→ 不渲染胶囊，不留「—」占位
  const cache: number | null = usage?.cachePercent ?? null;
  const cacheBad = cache != null && cache < 90;
  return <span className="tok-caps" role="status" aria-label="上下文用量">
    <span className="tok-cap" title="本轮输入 tokens（当前会话累计）">
      <em>输入</em>{ready && usage!.tokens != null ? <b>{fmt(usage!.tokens!)}</b> : <b className="tok-skel">—</b>}
    </span>
    <span className={`tok-cap tok-bar${tier}`} title={pct != null && pct > 85 ? "上下文接近上限——建议开新对话线（上下文重置）" : "上下文占用"} onClick={onEdit} style={onEdit ? { cursor: "pointer" } : undefined}>
      <i className="tok-track"><i style={{ width: `${pct ?? 0}%` }}/></i>
      {pct != null ? <b>{pct}%</b> : <b className="tok-skel">—</b>}
    </span>
    {cache != null && <span className={`tok-cap tok-cache${cacheBad ? " bad" : ""}`} title={`缓存命中率 ${Math.round(cache)}%（<90% 建议关注）`}>
      <em>缓存</em><b>{Math.round(cache)}%</b>
    </span>}
  </span>;
}
