import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { onSSE } from "../../lib/sse";
import type { AskCardAsk } from "./AskCard";

type Row = {
  id: string;
  state: string;
  deadlineAt?: number;
  summary?: string;
  question?: boolean;
  origin?: { session?: string };
  items?: unknown[];
  answers?: object | null;
  ask?: { questions?: unknown[] }; // 决策记录落盘的结构化问题体（刷新后选项不丢）
};
export type AskItem = AskCardAsk & { deadlineAt?: number };

// 优先使用列表的形态标记；旧投影缺标记时才按清单长度推断。
function isQuestion(row: Row) {
  return row.question ?? (row.items?.length === 0);
}

// 非问题不补查；问题缺 answers 时用详情复核，防止已答记录仍可提交。
async function hydrate(row: Row): Promise<Row> {
  if (row.state !== "pending" || row.question === false) return row;
  if (isQuestion(row) && "answers" in row && row.summary !== undefined) return row;
  try {
    const detail = await api<Row>(`/decisions/${encodeURIComponent(row.id)}`);
    return { ...row, ...detail };
  } catch (err) {
    // 单行网络故障不能妨碍其他卡更新，也不能当过期处理。
    return { ...row, state: (err as { status?: number }).status === 404 ? "missing" : "unavailable" };
  }
}

export function useAskFeed(sessionKey: string, seq = 1) {
  const lineKey = seq > 1 ? `${sessionKey}#${seq}` : sessionKey;
  const scope = useMemo(() => ({
    active: false, request: 0, dismissed: new Set<string>(),
    visible: [] as AskItem[], proposals: [] as AskCardAsk[],
    frames: new Map<string, AskCardAsk>(),
  }), [lineKey]);
  const [feed, setFeed] = useState({ scope, items: scope.visible, proposals: scope.proposals });
  const askItems = feed.scope === scope ? feed.items : [];
  const proposals = feed.scope === scope ? feed.proposals : [];
  const publish = useCallback(() => {
    if (!scope.active) return; // 旧会话的 POST 可能在换线后才返回
    setFeed({ scope, items: scope.visible, proposals: scope.proposals });
  }, [scope]);

  const reload = useCallback(async () => {
    if (!scope.active) return;
    const request = ++scope.request;
    try {
      const { decisions } = await api<{ decisions: Row[] }>(`/decisions?session=${encodeURIComponent(sessionKey)}`);
      if (request !== scope.request) return;
      const previous = new Map(scope.visible.filter(q => q.recordId).map(q => [q.id, q]));
      const candidates = new Map(decisions.filter(d => !d.origin?.session || d.origin.session === sessionKey).map(d => [d.id, d]));
      const absent = new Set<string>();
      // 列表查无时补查详情，双查无才失效；历史过期记录不主动弹卡。
      for (const q of previous.values()) {
        if (candidates.has(q.id)) continue;
        absent.add(q.id);
        candidates.set(q.id, {
          id: q.id, summary: q.question, deadlineAt: q.deadlineAt, state: q.stale ? "expired" : "pending",
        });
      }
      const rows = await Promise.all(Array.from(candidates.values(), hydrate));
      if (request !== scope.request) return;
      const items: AskItem[] = [];
      const batches: AskCardAsk[] = [];
      for (const d of rows) {
        if (scope.dismissed.has(d.id) || (d.origin?.session && d.origin.session !== sessionKey)) continue;
        const old = previous.get(d.id);
        const frame = scope.frames.get(d.id);
        // 提案卡（带 items/非 question 形态）从决策列表派生，不再只靠实时帧——但要按状态过滤：
        // 只有「待答」（未批准）的提案在刷新后显示批准卡（2026-12-17：否则已批准/已完成的 dc-5/dc-7 刷新全部重弹）；
        // 会话内有实时帧的仍按旧行为展示执行进度（直至用户关闭）。不进入问题列表或阻塞发送。
        const isProposal = d.question === false || Boolean(d.items?.length) || scope.proposals.some(p => p.recordId === d.id);
        if (isProposal) {
          const show = frame ? d.state !== "cancelled" && d.state !== "answered" : d.state === "pending";
          if (show) batches.push(frame ?? { id: d.id, recordId: d.id, question: d.summary ?? "", options: [] });
          continue;
        }
        if (old && (d.state === "unavailable" || d.state === "missing")) {
          items.push(d.state === "missing" && absent.has(d.id) ? { ...old, stale: true } : old);
        }
        if (old && d.state === "expired") items.push({ ...old, stale: true });
        if (d.state !== "pending" || !isQuestion(d) || d.answers) continue;
        // questions 双来源：实时帧优先（最新），落盘投影兜底（刷新/重启后帧已死）
        const qs = (frame?.questions as AskCardAsk["questions"]) ?? (d.ask?.questions as AskCardAsk["questions"] | undefined);
        items.push({ id: d.id, recordId: d.id, question: d.summary ?? "", deadlineAt: d.deadlineAt,
          questions: qs, options: qs ? [] : (frame?.options ?? []), multiSelect: frame?.multiSelect, detail: frame?.detail });
      }
      scope.visible = [...items, ...scope.visible.filter(q => !q.recordId)];
      scope.proposals = batches;
      publish();
    } catch { /* 拉取失败不是过期，保留当前卡片 */ }
  }, [sessionKey, scope, publish]);

  useEffect(() => {
    if (!sessionKey) return;
    scope.active = true;
    void reload();
    const off = onSSE(ev => {
      if (ev.type === "pi:decision") void reload();
      if (ev.type !== "ask" || (ev.key !== sessionKey && ev.key !== lineKey)) return;
      if (ev.event === "answered") {
        scope.visible = scope.visible.filter(q => q.recordId || q.id !== ev.id);
        publish();
        return;
      }
      if (ev.event !== "new") return;
      if (!ev.recordId) {
        if (!scope.visible.some(q => q.id === ev.id)) {
          scope.visible = [...scope.visible, { ...ev, options: ev.options ?? [], questions: (ev as { questions?: AskCardAsk["questions"] }).questions }];
          publish();
        }
        return;
      }
      // 只补充记录没有的选项；不能从通知创建待答。
      scope.frames.set(ev.recordId, ev);
      void reload();
    });
    return () => { scope.active = false; scope.request++; off(); };
  }, [sessionKey, lineKey, scope, reload, publish]);

  // 仅旧工具闸/插件会显式提供 expiresAt；不设默认超时，也不修改任何决策记录。
  useEffect(() => {
    const next = Math.min(...askItems.flatMap(q => !q.recordId && q.expiresAt ? [q.expiresAt] : []));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => {
      scope.visible = scope.visible.filter(q => q.recordId || !q.expiresAt || q.expiresAt > Date.now());
      publish();
    }, Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [askItems, scope, publish]);

  // 期限只安排重查，不依据浏览器时钟断言过期（服务端可能存在时差）。
  useEffect(() => {
    const next = Math.min(...askItems.flatMap(q => !q.stale && q.deadlineAt ? [q.deadlineAt] : []));
    if (!Number.isFinite(next)) return;
    const delay = next - Date.now();
    const timer = setTimeout(reload, delay < 0 ? 30000 : Math.min(delay + 1, 2147483647));
    return () => clearTimeout(timer);
  }, [askItems, reload]);

  const dismiss = (id: string) => {
    scope.dismissed.add(id);
    scope.visible = scope.visible.filter(i => i.id !== id);
    scope.proposals = scope.proposals.filter(p => p.recordId !== id);
    publish();
  };
  return { askItems, proposals, reload, dismiss };
}
