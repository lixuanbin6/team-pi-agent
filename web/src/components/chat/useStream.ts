// v8-P4 useStream：Chat 的 SSE 订阅（v8-P1 单例）——原 Chat.tsx 内联 useEffect 迁出
// 依赖 setters 由 Chat 传入；本 hook 不持有 EventSource（连接归 lib/sse）
import { useEffect, useRef } from "react";
import { api } from "../../api";
import { parsePlanLines } from "../PlanCard";
import { onSSE, onSseDown } from "../../lib/sse";
import { stripMemoryBlock } from "../../lib";
import { stripPlanLiveShared } from "./stream-shared";

export interface StreamDeps {
  activeKey: React.RefObject<string>;
  turnStartRef: React.RefObject<number>;
  deltaBuf: React.RefObject<string>;
  sendingRef: React.RefObject<boolean>;
  setBusyMap: (fn: (m: Record<string, boolean>) => Record<string, boolean>) => void;
  setBusy: (v: boolean) => void;
  setActiveModel: (v: string) => void;
  setLiveTool: (v: string) => void;
  setThinkBuf: (fn: (b: string) => string) => void;
  setLiveText: (v: string) => void;
  setPlan: (v: any) => void;
  setAsk: (v: any) => void;
  setProcessLog: (rows: any[]) => void;
  setHistory: (fn: (h: any[]) => any[]) => void;
  setSseDown: (v: boolean) => void;
  onError: (m: string) => void;
}

export function useStream(d: StreamDeps) {
  const ref = useRef(d);
  ref.current = d; // 每次渲染换最新 setter，订阅本身只挂一次
  useEffect(() => {
    const LIVE_TYPES = ["model", "tool", "thinking", "delta", "retry"];
    const off = onSSE((ev) => {
      try {
        const cur = ref.current;
        if (ev.key) {
          if (LIVE_TYPES.includes(ev.type)) cur.setBusyMap((m) => ({ ...m, [ev.key]: true }));
          if (ev.type === "done" || ev.type === "error") cur.setBusyMap((m) => ({ ...m, [ev.key]: false }));
        }
        const mine = cur.activeKey.current;
        // ponytail: 未选中会话时不吃 keyed 直播帧——否则后台会话的 delta/thinking 画进空对话（串台）
        if (ev.key && (!mine || (ev.key !== mine && !(ev.key === mine.split("#")[0] && !mine.includes("#"))))) return;
        if (LIVE_TYPES.includes(ev.type)) cur.setBusy(true);
        if (ev.type === "model") cur.setActiveModel(`${ev.provider}/${ev.model}${ev.thinking ? ` · ${ev.thinking}` : ""}`);
        if (ev.type === "tool") cur.setLiveTool(`${ev.name} ${String(JSON.stringify(ev.args ?? {})).slice(0, 90)}`);
        if (ev.type === "thinking") { cur.setThinkBuf((b) => stripMemoryBlock(b + ev.text).slice(-600)); cur.setLiveText(""); }
        if (ev.type === "delta") { cur.deltaBuf.current += ev.text; cur.setLiveText(stripPlanLiveShared(stripMemoryBlock(cur.deltaBuf.current.slice(-2000)))); }
        if (ev.type === "retry") cur.setLiveTool(`重试 ${ev.attempt}/${ev.maxAttempts} · ${Math.round((ev.delayMs ?? 0) / 1000)}s · ${String(ev.message).slice(0, 60)}`);
        if (ev.type === "plan") cur.setPlan(parsePlanLines(ev.lines as string[]));
        if (ev.type === "queue") { cur.setBusy(true); cur.setLiveTool(`⏳ 模型并发已满，排队中（第 ${ev.position} 位）——前序任务完成后自动开始`); }
        if (ev.type === "yunxiao-draft") window.dispatchEvent(new Event("pi:yunxiao"));
        if (ev.type === "ask") {
          if (ev.event === "new") cur.setAsk({ id: ev.id, question: ev.question, options: ev.options ?? [], detail: ev.detail, expiresAt: ev.expiresAt, expired: false });
          else cur.setAsk((a: any) => (a && a.id === ev.id ? { ...a, expired: true } : a));
        }
        if (ev.type === "error") cur.onError(ev.message);
        if (ev.type === "done") {
          cur.setBusy(false); cur.setLiveTool(""); cur.setThinkBuf(() => ""); cur.setLiveText(""); cur.deltaBuf.current = "";
          setTimeout(() => cur.setPlan(null), 12000); // plan/done 同毫秒批处理——延迟 12s 保留完成态摘要
          const wantKey = cur.activeKey.current;
          const [aid, arest] = wantKey.split(":");
          const [arole] = (arest ?? "").split("#"); // 原实现把 #seq 一起当 role 传给 /activity，seq>1 查不到过程
          api<any[]>(`/activity?ticket=${encodeURIComponent(aid || "")}&role=${arole || ""}&since=${cur.turnStartRef.current}&limit=80`)
            .then((rows) => {
              if (cur.activeKey.current !== wantKey) return; // 已换线
              cur.setProcessLog((rows ?? []).filter((r: any) => ["tool", "model", "error", "retry", "plan", "yunxiao-sync"].includes(r.type)).map((r: any) => ({
                type: r.type, ts: r.ts,
                text: r.type === "tool" ? `${r.name} ${String(JSON.stringify(r.args ?? {})).slice(0, 100)}`
                  : r.type === "error" ? String(r.message ?? "")
                  : r.type === "yunxiao-sync" ? `${r.status ?? ""} ${r.ok ? "OK" : r.message ?? ""}`
                  : r.model ? `${r.provider ?? ""}/${r.model}` : "",
              })));
            })
            .catch(() => {});
          if (!wantKey) return;
          const [hid, hrest] = wantKey.split(":");
          const [hrole, hseq] = hrest.split("#");
          api<{ msgs: { who: string; text: string }[] }>(`/history?id=${encodeURIComponent(hid)}&role=${hrole}${hseq ? `&seq=${hseq}` : ""}`)
            .then((r) => { if (cur.activeKey.current === wantKey) cur.setHistory(() => r.msgs ?? []); }) // 换线后旧 done 的 history 不覆盖
            .catch((e: any) => { if (cur.activeKey.current === wantKey) cur.onError(e.message); });
        }
      } catch { /* 坏帧跳过 */ }
    });
    const offDown = onSseDown(ref.current.setSseDown);
    return () => { off(); offDown(); };
  }, []);
}
