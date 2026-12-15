// v8-P4 useStream：Chat 的 SSE 订阅（v8-P1 单例）——原 Chat.tsx 内联 useEffect 迁出
// 依赖 setters 由 Chat 传入；本 hook 不持有 EventSource（连接归 lib/sse）
import { useEffect, useRef } from "react";
import { api } from "../../api";
import { parsePlanLines, extractPlanFromText, mergePlan, planFromHistory, advancePlan } from "../PlanCard";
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
  setPlan: (v: any) => void;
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
  const planBuf = useRef(""); // 本回合 delta 累积（PLAN 可能被 liveText 的 slice(-2000) 戚掉）
  const planSig = useRef(""); // 上次上卡签名（标题|步数|done 数），变了才 setPlan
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
          if (ev.source === "response") { planBuf.current = ""; planSig.current = ""; } // 新回合重开计划缓冲
        }
        if (ev.type === "tool") cur.setLiveTool(`${ev.name} ${String(JSON.stringify(ev.args ?? {})).slice(0, 90)}`);
        // PC-1 插件状态：只认当前会话（状态行按会话隔离）；解析到 tokens/s 才亮速度胶囊，解析不到回 null 隐藏；未接速度的页面（ConvsPage）静默忽略
        if (ev.type === "plugin-status") cur.setPluginSpeed?.(parseTokSpeed(String(ev.text ?? "")));
        if (ev.type === "thinking") { cur.setThinkBuf((b) => stripMemoryBlock(b + ev.text).slice(-600)); cur.setLiveText(""); }
        if (ev.type === "delta") {
          cur.deltaBuf.current += ev.text;
          planBuf.current += ev.text;
          cur.setLiveText(stripPlanLiveShared(stripMemoryBlock(cur.deltaBuf.current.slice(-2000))));
          // 流式解析 PLAN：不等 message_end，STEP n done/doing 一出现立即推进度
          const p = extractPlanFromText(planBuf.current);
          if (p) {
            const sig = `${p.title}|${p.steps.length}|${p.steps.filter((s) => s.done).length}|${p.steps.some((s) => s.doing)}`;
            if (sig !== planSig.current) {
              planSig.current = sig;
              cur.setPlan((prev: any) => mergePlan(prev, p));
            }
          }
          // 模型常不重发 PLAN 块：裸 STEP 行 / 步骤关键词（如正文提到「实施改动」）也推进度
          cur.setPlan((prev: any) => advancePlan(prev, ev.text) ?? prev);
        }
        if (ev.type === "retry") cur.setLiveTool(`重试 ${ev.attempt}/${ev.maxAttempts} · ${Math.round((ev.delayMs ?? 0) / 1000)}s · ${String(ev.message).slice(0, 60)}`);
        if (ev.type === "plan") {
          const p = parsePlanLines(ev.lines as string[]);
          if (p.steps.length) cur.setPlan((prev: any) => mergePlan(prev, p)); // message_end 全量也走合并：泛化完成卡不覆盖多步主计划
        }
        if (ev.type === "queue") { cur.setBusy(true); cur.setLiveTool(`⏳ 模型并发已满，排队中（第 ${ev.position} 位）——前序任务完成后自动开始`); }
        if (ev.type === "yunxiao-draft") window.dispatchEvent(new Event("pi:yunxiao"));
        if (ev.type === "ask") {
          if (ev.event === "new") cur.setAsk({ id: ev.id, question: ev.question, options: ev.options ?? [], detail: ev.detail, expiresAt: ev.expiresAt, expired: false, recordId: ev.recordId });
          else cur.setAsk((a: any) => (a && a.id === ev.id ? { ...a, expired: true } : a));
        }
        if (ev.type === "error") cur.onError(ev.message);
        if (ev.type === "done") {
          cur.setBusy(false); cur.setLiveTool(""); cur.setThinkBuf(() => ""); cur.setLiveText(""); cur.deltaBuf.current = "";
          // 本轮结束：子任务完成要能体现——没被模型标 done 的步骤全部勾上（一张卡 4/4，不再停 0/4）
          cur.setPlan((prev: any) => {
            if (!prev?.steps?.length) return prev;
            if (prev.steps.every((s: any) => s.done)) return prev;
            return { ...prev, steps: prev.steps.map((s: any) => ({ ...s, done: true, doing: false })) };
          });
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
              const restored = planFromHistory(r.msgs ?? []);
              if (restored) cur.setPlan((prev: any) => {
                const merged = mergePlan(prev, restored);
                // 本轮已 done：历史里没标 done 的步骤也全勾（与上面 done 勾全一致）
                return merged.steps.every((s: any) => s.done) ? merged : { ...merged, steps: merged.steps.map((s: any) => ({ ...s, done: true, doing: false })) };
              });
            })
            .catch((e: any) => { if (cur.activeKey.current === wantKey) cur.onError(e.message); });
        }
      } catch { /* 坏帧跳过 */ }
    });
    const offDown = onSseDown(ref.current.setSseDown);
    return () => { off(); offDown(); };
  }, []);
}
