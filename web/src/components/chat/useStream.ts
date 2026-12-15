// v8-P4 useStream：Chat 的 SSE 订阅（v8-P1 单例）——原 Chat.tsx 内联 useEffect 迁出
// 依赖 setters 由 Chat 传入；本 hook 不持有 EventSource（连接归 lib/sse）
import { useEffect, useRef } from "react";
import { api } from "../../api";
import { applyFrame, restoreFromHistory } from "../../lib/planStore";
import { onSSE, onSseDown } from "../../lib/sse";
import { stripMemoryBlock } from "../../lib";
import { parseTokSpeed } from "./TokenCapsules";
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
  setAsk: (v: any) => void;
  setProcessLog: (rows: any[]) => void;
  setHistory: (fn: (h: any[]) => any[]) => void;
  setSseDown: (v: boolean) => void;
  setPluginSpeed?: (v: number | null) => void; // 可选：ConvsPage 等无速度胶囊的页面不传（PC-1 4.3 收尾）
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
        // PC-1 插件通道：notify 全局可见（转发 window 事件，App 统一弹 toast）——放在会话过滤前，后台会话也能看见
        if (ev.type === "plugin-notify") window.dispatchEvent(new CustomEvent("pi:plugin-notify", { detail: { message: String(ev.message ?? ""), level: ev.level === "error" ? "error" : ev.level === "warning" ? "warn" : "info" } }));
        const mine = cur.activeKey.current;
        // ponytail: 未选中会话时不吃 keyed 直播帧——否则后台会话的 delta/thinking 画进空对话（串台）
        if (ev.key && (!mine || (ev.key !== mine && !(ev.key === mine.split("#")[0] && !mine.includes("#"))))) return;
        if (LIVE_TYPES.includes(ev.type)) cur.setBusy(true);
        if (ev.type === "model") {
          cur.setActiveModel(`${ev.provider}/${ev.model}${ev.thinking ? ` · ${ev.thinking}` : ""}`);
        }
        if (ev.type === "tool") cur.setLiveTool(`${ev.name} ${String(JSON.stringify(ev.args ?? {})).slice(0, 90)}`);
        // PC-1 插件状态：只认当前会话（状态行按会话隔离）；解析到 tokens/s 才亮速度胶囊，解析不到回 null 隐藏；未接速度的页面（ConvsPage）静默忽略
        if (ev.type === "plugin-status") cur.setPluginSpeed?.(parseTokSpeed(String(ev.text ?? "")));
        if (ev.type === "thinking") { cur.setThinkBuf((b) => stripMemoryBlock(b + ev.text).slice(-600)); cur.setLiveText(""); }
        if (ev.type === "delta") {
          cur.deltaBuf.current += ev.text;
          cur.setLiveText(stripPlanLiveShared(stripMemoryBlock(cur.deltaBuf.current.slice(-2000))));
        }
        if (ev.type === "retry") cur.setLiveTool(`重试 ${ev.attempt}/${ev.maxAttempts} · ${Math.round((ev.delayMs ?? 0) / 1000)}s · ${String(ev.message).slice(0, 60)}`);
        if (ev.type === "plan") applyFrame(ev.plan); // 结构化 Plan：updatedAt 单调合并（旧帧丢弃）
        if (ev.type === "queue") { cur.setBusy(true); cur.setLiveTool(`⏳ 模型并发已满，排队中（第 ${ev.position} 位）——前序任务完成后自动开始`); }
        // 阶段三·任务 4：旧写窗口 pi:yunxiao 派发已删（唯一消费方门控条已退场，全仓无其他监听者）
        if (ev.type === "ask") {
          if (ev.event === "new") cur.setAsk({ id: ev.id, question: ev.question, options: ev.options ?? [], detail: ev.detail, expiresAt: ev.expiresAt, expired: false, recordId: ev.recordId });
          else cur.setAsk((a: any) => (a && a.id === ev.id ? { ...a, expired: true } : a));
        }
        if (ev.type === "error") cur.onError(ev.message);
        if (ev.type === "done") {
          cur.setBusy(false); cur.setLiveTool(""); cur.setThinkBuf(() => ""); cur.setLiveText(""); cur.deltaBuf.current = "";
          // 进度真实（Phase 1）：done 帧不再前端补勾——卡面就是 kernel 上报的真实状态
          const wantKey = cur.activeKey.current;
          const [aid, arest] = wantKey.split(":");
          const [arole] = (arest ?? "").split("#"); // 原实现把 #seq 一起当 role 传给 /activity，seq>1 查不到过程
          api<any[]>(`/activity?ticket=${encodeURIComponent(aid || "")}&role=${arole || ""}&since=${cur.turnStartRef.current}&limit=80`)
            .then((rows) => {
              if (cur.activeKey.current !== wantKey) return; // 已换线
              const pick = (r: any) => ({
                type: r.type, ts: r.ts,
                text: r.type === "tool" ? `${r.name} ${String(JSON.stringify(r.args ?? {})).slice(0, 100)}`
                  : r.type === "error" ? String(r.message ?? "")
                  : r.type === "yunxiao-sync" ? `${r.status ?? ""} ${r.ok ? "OK" : r.message ?? ""}`
                  : r.model ? `${r.provider ?? ""}/${r.model}` : "",
              });
              const timeline = (rows ?? []).filter((r: any) => ["tool", "model", "error", "retry", "plan", "yunxiao-sync"].includes(r.type)).map(pick).sort((a: any, b: any) => a.ts - b.ts); // M3 时间线按原始顺序
              cur.setProcessLog(timeline);
            })
            .catch(() => {});
          if (!wantKey) return;
          const [hid, hrest] = wantKey.split(":");
          const [hrole, hseq] = hrest.split("#");
          api<{ msgs: { who: string; text: string }[] }>(`/history?id=${encodeURIComponent(hid)}&role=${hrole}${hseq ? `&seq=${hseq}` : ""}`)
            .then((r) => {
              if (cur.activeKey.current !== wantKey) return; // 换线后旧 done 的 history 不覆盖
              cur.setHistory(() => r.msgs ?? []);
              // 刷新/重进恢复：优先多步主计划；末尾泛化 1 步完成卡只用来标全 done
              restoreFromHistory(wantKey.split("#")[0], r); // plans 优先，旧文本兜底；key 去掉 #seq 对齐 store 口径（审查 Important #2）
            })
            .catch((e: any) => { if (cur.activeKey.current === wantKey) cur.onError(e.message); });
        }
      } catch { /* 坏帧跳过 */ }
    });
    const offDown = onSseDown(ref.current.setSseDown);
    return () => { off(); offDown(); };
  }, []);
}
