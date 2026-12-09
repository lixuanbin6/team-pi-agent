// events.ts — v7-O1 事件台账：结构性事件落 JSONL（按天滚动，保留 7 天）
// 只落 model/tool/plan/error/done/queue/retry/ask/turn 等结构事件；delta/thinking 不落（量太大）
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "./paths";

export const EVENTS_DIR = join(WF_ROOT, "events");
const KEEP_DAYS = 7;
const STRUCT = new Set(["model", "tool", "plan", "error", "done", "queue", "retry", "ask", "queue-start", "turn", "yunxiao-sync", "gate", "notice"]);
// gate：TEAM-DEPLOY A2 人工闸确认/认领事件（operator 入事件流）；notice：G7 插件升级提醒（SSE 提示通道）

export function logEvent(ev: Record<string, unknown>): void {
  if (!ev || typeof ev.type !== "string" || !STRUCT.has(ev.type)) return;
  try {
    mkdirSync(EVENTS_DIR, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const line = JSON.stringify({ ts: Date.now(), ...ev }) + "\n";
    appendFileSync(join(EVENTS_DIR, `${day}.jsonl`), line);
  } catch { /* 台账失败不阻塞主流程 */ }
}

export function cleanOldEvents(): void {
  try {
    if (!existsSync(EVENTS_DIR)) return;
    const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
    for (const f of readdirSync(EVENTS_DIR)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (m && Date.parse(m[1]) < cutoff) { try { unlinkSync(join(EVENTS_DIR, f)); } catch {} }
    }
  } catch {}
}

export interface ActivityItem { ts: number; key?: string; type: string; [k: string]: unknown }

export function queryEvents(opts: { ticket?: string; role?: string; since?: number; limit?: number; type?: string }): ActivityItem[] {
  const limit = Math.min(opts.limit ?? 200, 500);
  const since = opts.since ?? 0;
  const prefix = opts.ticket
    ? `${opts.ticket}${opts.role ? `:${opts.role}` : ""}`
    : "";
  const out: ActivityItem[] = [];
  try {
    if (!existsSync(EVENTS_DIR)) return out;
    const files = readdirSync(EVENTS_DIR).filter((f) => f.endsWith(".jsonl")).sort().reverse(); // 新文件在前
    for (const f of files) {
      if (out.length >= limit) break;
      let text = "";
      try { text = readFileSync(join(EVENTS_DIR, f), "utf8"); } catch { continue; }
      const lines = text.split("\n").reverse(); // 新行在前
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line) as ActivityItem;
          if (!ev.ts || ev.ts < since) continue;
          if (prefix && !(typeof ev.key === "string" && (ev.key === prefix || ev.key.startsWith(prefix + ":") || ev.key.startsWith(prefix + "#")))) continue;
          if (opts.type && ev.type !== opts.type) continue;
          out.push(ev);
          if (out.length >= limit) break;
        } catch { /* 坏行跳过 */ }
      }
    }
  } catch {}
  return out;
}
