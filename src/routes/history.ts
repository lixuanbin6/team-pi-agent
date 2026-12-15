// history.ts — P0-a 只读路由·历史域（history/conversations/state/context/artifacts/trash/queue）
// 纯移动自 kernel.ts routes 表；agent 核心状态（sessions/busyList/pendingQueue）经 deps 注入，P0-c 收编 core/agent 后换真源
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { STATE_FILE, HIST_DIR, MODELS_FILE } from "../core/paths";
import { loadHist, readHistFile } from "../core/history";
import { getPlanState } from "../core/plan-store";
import { loadState } from "../core/tickets";
import { queryEvents } from "../core/events";
import { readAudit, AUDIT_FILE } from "../core/audit";
import { ROLES } from "../core/workflow";
import { loadStore } from "../models";
import type { RouteTable } from "./types";

export interface HistoryDeps {
  sessions: Map<string, AgentSession>;                       // 活跃会话表（P0-c 后由 core/agent 持有）
  busyList: () => string[];                                  // busy 工单 id 列表（含流式中会话）
  pendingQueue: (key: string) => { id: string; text: string }[]; // busy 会话的 pending 插话队列
  isQueuePaused: (key: string) => boolean; // v11 M2：停止后队列暂停标志（UI 显「已暂停」）
  currentWorkspace: () => string;
  agentsSnapshot?: () => { slots: { used: number; max: number }; waiters: number; busy: string[] };
}

export const historyRoutes = (d: HistoryDeps): RouteTable => ({
    "GET /agents": () => Response.json(d.agentsSnapshot?.() ?? { slots: { used: 0, max: 0 }, waiters: 0, busy: d.busyList() }),
    "GET /activity": (req) => {
      const u = new URL(req.url);
      return Response.json(queryEvents({
        ticket: u.searchParams.get("ticket") ?? undefined,
        role: u.searchParams.get("role") ?? undefined,
        since: Number(u.searchParams.get("since") ?? "0") || undefined,
        limit: Number(u.searchParams.get("limit") ?? "0") || undefined,
        type: u.searchParams.get("type") ?? undefined,
      }));
    },
    // TEAM-DEPLOY A2：审计尾读（operator/动作/对象/时间；?tail=N 默认 200，新→旧）。前端待对接：操作留痕面板
    "GET /audit": (req) => {
      const u = new URL(req.url);
      const tail = Math.min(Math.max(Number(u.searchParams.get("tail") ?? "200") || 200, 1), 2000);
      return Response.json({ file: AUDIT_FILE, entries: readAudit(tail) });
    },
    "GET /history": (req) => {
      const url = new URL(req.url);
      const id = url.searchParams.get("id") ?? "";
      const role = url.searchParams.get("role") ?? "";
      const seq = Number(url.searchParams.get("seq") ?? "0") || undefined;
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      const session = d.sessions.get(key);
      // 存量消息剥离 <memory-context> 块（模型曾复述系统注入内容，界面不展示）
      const clean = (msgs: { who: string; text: string }[]) => msgs.map((m) => ({ ...m, text: m.text.replace(/<memory-context>[\s\S]*?<\/memory-context>/g, "").trim() }));
      const hist = clean(loadHist(key, seq));
      // 刷新后不丢生成中的内容：会话 streaming 时，取 SessionManager 里未闭合的 assistant 消息
      let streaming: { busy: boolean; text: string; model?: string } | undefined;
      if (session?.agent.state.isStreaming) {
        const msgs = session.sessionManager.buildSessionContext().messages as any[];
        const last = msgs[msgs.length - 1];
        const text = Array.isArray(last?.content)
          ? last.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("")
          : "";
        const m = session.agent.state.model;
        streaming = { busy: true, text, model: m ? `${m.provider}/${m.id}` : undefined };
      }
      return Response.json({ msgs: hist, plans: getPlanState(key), ...(streaming ? { streaming } : { busy: session?.agent.state.isStreaming ?? false }) });
    },
    "GET /conversations": () => {
      if (!existsSync(HIST_DIR)) return Response.json([]);
      const s = loadState();
      const out: any[] = [];
      // ponytail: state 锚定解析——每票 × 角色 组合出候选文件名（与 histFile 同规则），中文 id 兼容
      for (const t of Object.values(s.tickets)) {
        const safe = t.id.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, "_");
        // ponytail: wecom 频道票的历史文件名含中文频道名（旧规则未折叠），按「频道名 + __role」前缀匹配
        const chanName = t.channel ?? (t.alias ?? "").replace(/^频道 · /, "");
        for (const roleName of Object.keys(ROLES)) {
          const files = readdirSync(HIST_DIR).filter((x) => x.endsWith(".json") && (x.startsWith(`${safe}__${roleName}`) || (chanName && x.startsWith(`wecom__${chanName}`))));
          for (const f of files) {
            const legacy = f.startsWith("wecom__"); // 旧命名无 role 段
            const seq = Number((/__([\d+]+)\.json$/.exec(f) || [])[1] ?? 1);
            let hf;
            try { hf = readHistFile(join(HIST_DIR, f)); } catch { continue; }
            const msgs = hf.msgs ?? [];
            const last = msgs[msgs.length - 1];
            const updatedAt = last?.at ?? statSync(join(HIST_DIR, f)).mtime.toISOString();
            out.push({ id: t.id, role: legacy ? "developer" : roleName, seq, project: t.project ?? d.currentWorkspace(), channel: t.channel, title: hf.title, count: msgs.length, updatedAt: String(updatedAt), preview: String(last?.text ?? "").slice(0, 60) ?? "新对话" });
          }
        }
      }
      // ponytail: 去重（同 id+role+seq 只留一条）
      const seen = new Set<string>();
      const dedup = out.filter((c) => { const k = `${c.id}:${c.role}:${c.seq}`; if (seen.has(k)) return false; seen.add(k); return true; });
      dedup.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return Response.json(dedup);
    },
    // state.json 在首次启动、尚无任何工单时不存在——此前直接 readFileSync 会让全新部署的看板首屏 500。
    // 不存在 = 空看板，而不是错误。
    "GET /state": () => Response.json({ ...(existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : { tickets: {} }), busy: d.busyList() }),
    // 会话上下文用量：{tokens, contextWindow, percent, cachePercent?}（pi getContextUsage 现成 + getSessionStats 缓存字段）
    // 未跑过 prompt 的会话（sessions 无键）用模型默认 ctx + tokens 0，而不是隐藏——UI 始终可见剩余预算
    "GET /context": (req) => {
      const id = new URL(req.url).searchParams.get("id");
      const role = new URL(req.url).searchParams.get("role");
      const session = id && role ? d.sessions.get(`${id}:${role}`) : undefined;
      const u = session?.getContextUsage();
      if (u) {
        // 缓存率（BATCH-EXEC 2026-12-10 任务 1.3）：会话累计口径 cachePercent = cacheRead / (input + cacheRead) × 100。
        // 数据源：pi-ai Usage{input, cacheRead, cacheWrite}（pi-ai/dist/types.d.ts），AgentSession.getSessionStats()
        // 聚合全部会话条目 usage（含被压缩历史 = 实际计费口径，agent-session.d.ts:936）。
        // 不用单轮口径：首轮请求 cacheRead=0 会显 0% 误导。分母 0（会话无任何 LLM usage）→ null，前端隐藏胶囊。
        const t = session!.getSessionStats().tokens;
        const denom = t.input + t.cacheRead;
        return Response.json({ tokens: u.tokens, contextWindow: u.contextWindow, percent: u.percent, cachePercent: denom > 0 ? (t.cacheRead / denom) * 100 : null });
      }
      const modelName = (session?.agent.state.model?.id ?? ROLES[role!]?.model.split(":")[0]) || "";
      const store = loadStore(MODELS_FILE);
      const provider = session?.agent.state.model?.provider ?? Object.keys(store).find((n) => (store[n]?.models ?? []).some((m: any) => m.id === modelName)) ?? "";
      const mw = (store[provider]?.models ?? []).find((m: any) => m.id === modelName);
      // 内置注册表模型（如 zai/glm-5.2）models-store 无记录但 pi 自带 contextWindow；会话存在时优先取
      const fallbackWindow = session?.agent.state.model?.contextWindow ?? mw?.contextWindow ?? 0;
      return Response.json({ tokens: 0, contextWindow: fallbackWindow, percent: fallbackWindow ? 0 : null });
    },
    // 产物只读：state.json 已有全部字段（ref/reply/verdict），差一个端点
    "GET /artifacts": (req) => {
      const u = new URL(req.url);
      const id = u.searchParams.get("id");
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      const artifacts = loadState().tickets[id]?.artifacts ?? {};
      // ?stage=xxx → 直接返回该阶段产物正文（定性闸门读 CLASSIFICATION 行用，无需二次请求文件）
      const stage = u.searchParams.get("stage");
      if (stage) {
        const a = (artifacts as Record<string, any>)[stage];
        if (!a?.ref) return Response.json({ error: `工单 ${id} 无 ${stage} 产物` }, { status: 404 });
        try { return Response.json({ text: readFileSync(a.ref, "utf8") }); }
        catch (e: any) { return Response.json({ error: `产物文件不可读: ${e.message}` }, { status: 500 }); }
      }
      return Response.json(artifacts);
    },
    // 回收站：删除的会话可列出/恢复
    "GET /trash": () => {
      const dir = join(HIST_DIR, "trash");
      if (!existsSync(dir)) return Response.json([]);
      return Response.json(readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => {
        // 文件名 HLKCRM-3809__analyst__2.178799....json（role 段不含 __）
        const m = /^(.*)__([a-z]+)__(\d+)\.(\d+)\.json$/i.exec(f);
        let title = "";
        try { title = readHistFile(join(dir, f)).title ?? ""; } catch {}
        return { file: f, id: m?.[1] ?? f, role: m?.[2] ?? "", seq: Number(m?.[3] ?? 0), at: Number(m?.[4] ?? 0), title };
      }));
    },
    // 消息队列卡片：查看/上移/删除 busy 会话的 pending 插话；paused=停止后扣住中（UI 显已暂停徽章）
    "GET /queue": (req) => {
      const id = new URL(req.url).searchParams.get("id");
      const role = new URL(req.url).searchParams.get("role");
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      // 队列卡全文返回：UI 展示与插话/立即都用原文，不再 slice(0,120) 截断
      return Response.json({ paused: d.isQueuePaused(key), queue: d.pendingQueue(key).map((x) => ({ id: x.id, text: x.text })) });
    },
});
