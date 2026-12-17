// tickets.ts — P0-b 写路由·工单/会话/队列域（conversations×4/trash-restore/queue×2/pin/worktree×2/meta/tickets/advance/stop）
// 纯移动自 kernel.ts routes 表；agent 状态与 kernel 函数（advance/runRole/autoPair/setTicketMeta…）经 deps 注入，不 import kernel
import { mkdirSync, renameSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve as pathResolve } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { WF_ROOT, HIST_DIR, PI_SESSION_DIR, projectConfigFile } from "../core/paths";
import { readHistFile, histFile, maxSeqInDir, curSeq, setActiveSeq, deleteActiveSeq, writeHist } from "../core/history";
import { loadState, saveState, upsert, pinWorktree, claimTicket } from "../core/tickets";
import { currentOperator } from "../core/auth";
import { audit } from "../core/audit";
import { normalizePinSuggestion, starLink, classifyPinDescribe, type PinSuggestion } from "../pin-suggest";
import { ensureWorktree } from "../core/worktree";
import { loadDeployConfig, validateDeployEnvironment, validatePublishBlock, type DeployConfig, type PublishBlock } from "../core/deploy/config";
import type { RouteTable } from "./types";

export interface TicketDeps {
  sessions: Map<string, AgentSession>;
  busyTickets: Set<string>;
  lastReplyOf: Map<string, string>;
  lastErrorOf: Map<string, string>;
  pendingQueue: (key: string) => { id: string; text: string; image?: string }[];
  removeQueued: (key: string, msgId: string) => void; // v11 WAL 同步删
  clearQueued: (key: string) => void;
  pauseQueue: (key: string) => void;
  resumeQueue: (key: string) => void;
  drainQueue: (key: string, session: AgentSession) => void;
  watchStop: (key: string) => void;
  markAborted: (key: string) => void; // pi 1.8：中断收尾标记——收尾处理器据它跳过 turn/计划卡全勾（详见 core/agent.ts abortedKeys）
  disposeSession: (key: string) => void;
  advance: (id: string, to: any, confirm?: boolean, opts?: { environment?: string; publish?: PublishBlock }) => Promise<any>;
  runRole: (ticketId: string, roleName: string, opts?: any) => Promise<any>;
  autoPairRelated: (serial: string) => Promise<string[]>;
  emit: (event: object) => void;
  setTicketMeta: (id: string, patch: { sprint?: string; alias?: string; archived?: boolean; planStart?: string; planEnd?: string; yxStatus?: string; kind?: "requirement" | "risk" | "bug"; scale?: "light" | "full"; contractWaiver?: boolean; contractWaiverBy?: string; contractWaiverAt?: string }) => unknown;
  currentWorkspace: () => string;
  workspaceFile: () => string;
  repairTicket?: (id: string) => Promise<{ ok: boolean; attempts: number; message: string }>;
  // pin 智能拆票（P2.3）：describe → LLM 分类建议；kernel 注入 classifyPinDescribe（单测可替身）
  pinClassify?: (describe: string) => Promise<{ suggestion?: PinSuggestion; error?: string }>;
  // G-1 部署编排：发布配置读取（缺省 loadDeployConfig；单测注入替身，不需真实 deploy.json）
  deployConfig?: () => DeployConfig | null;
}

export const ticketsRoutes = (d: TicketDeps): RouteTable => ({
    "POST /conversations/new": async (req) => {
      const { id, role } = await req.json();
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      // ponytail: 空线复用——最新历史线没有消息时直接返回它，防看板点「对话」/连点新对话堆一排空会话
      const latest = maxSeqInDir(key);
      if (latest >= 1) {
        try {
          if (!(readHistFile(histFile(key, latest)).msgs ?? []).length) { setActiveSeq(key, latest); return Response.json({ ok: true, seq: latest, reused: true }); }
        } catch { /* 文件坏了走正常新建 */ }
      }
      const next = maxSeqInDir(key) + 1;
      setActiveSeq(key, next);
      writeHist(key, next, { msgs: [] });
      // 运行中的会话切到新线不打断：内核侧 agent 继续跑，只是 UI 视图换线
      const sess = d.sessions.get(key);
      if (sess && !sess.agent.state.isStreaming) { sess.dispose(); d.sessions.delete(key); d.lastReplyOf.delete(key); d.lastErrorOf.delete(key); }
      return Response.json({ ok: true, seq: next });
    },
    "DELETE /conversations": async (req) => {
      const { id, role, seq } = await req.json();
      if (!id || !role || !seq) return Response.json({ error: "id、role、seq 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      const file = histFile(key, Number(seq));
      if (!existsSync(file)) return Response.json({ error: "会话不存在" }, { status: 404 });
      const nativeFile = readHistFile(file).sessionFile;
      if (curSeq(key) === Number(seq)) {
        deleteActiveSeq(key);
        d.disposeSession(key);
      }
      // ponytail: rename 进回收站（同盘原子），误删可从 /trash 恢复；不自动清理，真满了再说
      const trashDir = join(HIST_DIR, "trash");
      mkdirSync(trashDir, { recursive: true });
      const stamp = Date.now();
      const base = `${id}__${role}__${seq}`;
      renameSync(file, join(trashDir, `${base}.${stamp}.json`));
      if (nativeFile && pathResolve(nativeFile).startsWith(`${pathResolve(PI_SESSION_DIR)}/`) && existsSync(nativeFile)) {
        renameSync(nativeFile, join(trashDir, `${base}.${stamp}.jsonl`));
      }
      return Response.json({ ok: true });
    },
    "POST /conversations/select": async (req) => {
      const { id, role, seq } = await req.json();
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      if (!existsSync(histFile(key, seq))) return Response.json({ error: "会话不存在" }, { status: 404 });
      setActiveSeq(key, seq);
      // 运行中的会话切走不打断（并行多对话核心语义）：内核侧 agent 继续跑，切回时 /history streaming 恢复
      // 仅同 key 且未在跑的旧会话才销毁
      const sess = d.sessions.get(key);
      if (sess && !sess.agent.state.isStreaming) { sess.dispose(); d.sessions.delete(key); d.lastReplyOf.delete(key); d.lastErrorOf.delete(key); }
      return Response.json({ ok: true, seq });
    },
    "POST /conversations/rename": async (req) => {
      const { id, role, seq, title } = await req.json();
      if (!id || !role || !seq || !String(title ?? "").trim()) return Response.json({ error: "id、role、seq、title 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      const file = histFile(key, Number(seq));
      if (!existsSync(file)) return Response.json({ error: "会话不存在" }, { status: 404 });
      const hf = readHistFile(file);
      hf.title = String(title).trim().slice(0, 60);
      writeFileSync(file, JSON.stringify(hf, null, 2));
      return Response.json({ ok: true, title: hf.title });
    },
    "POST /trash/restore": async (req) => {
      const { file } = await req.json();
      const dir = join(HIST_DIR, "trash");
      const src = join(dir, file);
      if (!file || !existsSync(src)) return Response.json({ error: "回收站无此文件" }, { status: 404 });
      // 0 条空线不恢复（恢复只会制造幽灵条目）
      try { if ((readHistFile(src).msgs ?? []).length === 0) return Response.json({ error: "空会话无需恢复" }, { status: 400 }); } catch {}
      const base = file.replace(/\.\d+\.json$/, "");
      const jsonlSrc = src.replace(/\.json$/, ".jsonl");
      // 会话已存在同名 → seq 递增避让
      const m = /^(.*)__([a-z]+)__(\d+)$/i.exec(base);
      const id = m?.[1] ?? base, role = m?.[2] ?? "";
      const seq = maxSeqInDir(`${id}:${role}`) + 1;
      const destHist = histFile(`${id}:${role}`, seq);
      renameSync(src, destHist);
      if (existsSync(jsonlSrc)) renameSync(jsonlSrc, join(PI_SESSION_DIR, `${base}__s${seq}.jsonl`));
      // 更新恢复后的 sessionFile 指向
      const hf = readHistFile(destHist);
      if (hf.sessionFile) { hf.sessionFile = join(PI_SESSION_DIR, `${base}__s${seq}.jsonl`); writeHist(`${id}:${role}`, seq, hf); }
      return Response.json({ ok: true, id, role, seq });
    },
    "POST /queue/move": async (req) => {
      const { id, role, msgId } = await req.json();
      const q = d.pendingQueue(`${id}:${role}`);
      const i = q.findIndex((x) => x.id === msgId);
      if (i > 0) { const [m] = q.splice(i, 1); q.unshift(m); }
      return Response.json({ ok: true });
    },
    "DELETE /queue": async (req) => {
      const { id, role, msgId } = await req.json();
      d.removeQueued(`${id}:${role}`, msgId); // 内存 + WAL 同步删
      return Response.json({ ok: true });
    },
    // 三段语义「立即」：中断当前轮，该条马上执行，其余排队消息保留、这轮跑完继续按序发出（Wa steerImmediate 单入口）
    "POST /queue/run": async (req) => {
      const { id, role, msgId } = await req.json();
      const key = `${id}:${role}`;
      d.resumeQueue(key);
      const q = d.pendingQueue(key);
      const i = q.findIndex((x) => x.id === msgId);
      if (i < 0) return Response.json({ error: "消息不在队列" }, { status: 404 });
      const [m] = q.splice(i, 1); q.unshift(m);
      const session = d.sessions.get(key);
      if (session?.agent.state.isStreaming) { d.markAborted(key); session.abort().catch(() => {}); }
      if (session) d.drainQueue(key, session);
      return Response.json({ ok: true, running: m.text });
    },
    // 三段语义「清空」：唯一下队入口（内存 + pending WAL 同步清）
    "POST /queue/clear": async (req) => {
      const { id, role } = await req.json();
      d.clearQueued(`${id}:${role}`);
      return Response.json({ ok: true });
    },
    "POST /pin": async (req) => {
      const { id, worktree, project, kind, scale, describe, confirm, suggestion } = await req.json();
      // G3：建票时选规模档（light=轻量流程）。G-2：建票时选工单类型（bug=缺陷修复快车道，跳过方案分析直达修复）。非法值在这里拍 400，
      // 而不是让 setTicketMeta 的异常变成 500；中途（非 picked）改档不阻断建单——静默忽略
      if (scale !== undefined && !["light", "full"].includes(scale)) return Response.json({ error: `scale 只允许 light|full（收到 ${scale}）` }, { status: 400 });
      if (kind !== undefined && !["requirement", "risk", "bug"].includes(kind)) return Response.json({ error: `kind 只允许 requirement|risk|bug（收到 ${kind}）` }, { status: 400 });
      // P2.3 pin 智能拆票（第一段）：describe → LLM 分类建议，suggestOnly 不建票——路由知识进上下文、权限进代码：
      // LLM 只建议（拆几票/各端 project/别名），人一键确认后经 confirm 分支批量建票
      if (typeof describe === "string" && describe.trim() && !confirm) {
        // deps 注入优先（单测替身）；缺省走真通道（llm-client 读现有 provider 配置）
        const classify = d.pinClassify ?? classifyPinDescribe;
        const out = await classify(describe.trim());
        return Response.json({
          suggestOnly: true,
          suggestion: out.suggestion ?? null,
          error: out.error,
          hint: "人工确认/修正后携 confirm:true + suggestion 重发本接口即批量建票（related[] 星型互联指向后端契约锚）；云效子项号人工创建后回填各票 id，alias 可填子项号占位",
        });
      }
      // P2.3 第二段：确认建票——不调 LLM（建议已由人工过目），校验后批量 upsert + 星型 related
      if (confirm) {
        const norm = normalizePinSuggestion(suggestion);
        if (!norm.ok) return Response.json({ error: norm.error }, { status: 400 });
        const sug = norm.suggestion;
        const created: string[] = [];
        for (const t of [sug.backend, ...sug.frontends].filter((x): x is NonNullable<typeof x> => Boolean(x))) {
          upsert(t.id);
          const s = loadState();
          const tk = s.tickets[t.id]!;
          tk.project = t.project;
          tk.alias = t.alias?.trim() || t.alias || t.id;
          if (t.consumers?.length) tk.consumers = t.consumers; // 消费端结构化字段（批次 3 任务 3.2）：可选，缺省不落盘（旧流程行为不变）
          tk.updatedAt = new Date().toISOString();
          saveState(s);
          created.push(t.id);
        }
        const anchor = sug.backend?.id;
        if (anchor) {
          const s = loadState();
          starLink(s, anchor, sug.frontends.map((f) => f.id));
          saveState(s);
        }
        return Response.json({ ok: true, suggestOnly: false, created, anchor: anchor ?? null, suggestion: sug, note: "已建票并互联；后续可在各票上继续 /pin 补钉 worktree、/advance 推进；契约锚 = 后端票" });
      }
      const exist = loadState().tickets[id];
      if (exist && (exist.project ?? d.currentWorkspace()) !== (project ?? d.currentWorkspace())) {
        return Response.json({ error: `工单 ${id} 已属于项目 ${exist.project ?? d.currentWorkspace()}。同一需求在另一项目请用该端自己的云效子任务号建票（如前端 4088），再用「关联工单」互相绑定` }, { status: 409 });
      }
      // 不传 worktree 时：项目配置的 path（本机已有目录）→ 项目 repo，逐级兜底——建单只需填工单号
      const pname = project ?? d.currentWorkspace();
      let cfgPath: string | undefined;
      try { cfgPath = JSON.parse(readFileSync(projectConfigFile(pname), "utf8"))?.path; } catch {}
      const wt = worktree || cfgPath || join(WF_ROOT, "projects", pname, "repo");
      if (!existsSync(pathResolve(wt))) return Response.json({ error: `worktree 路径不存在：${wt}` }, { status: 400 });
      const pinned = pinWorktree(id, wt, project);
      // G3：scale 落盘（light 落，full 为缺省语义不落盘）；票已在后续阶段时忽略（setTicketMeta 会拒，不阻断建单）。
      // G-2：kind 同款——bug/risk 落盘，requirement 为缺省语义不落盘
      if (scale !== undefined) {
        const st = loadState().tickets[id];
        if (!st || st.stage === "picked") { try { d.setTicketMeta(id, { scale }); } catch {} }
      }
      if (kind !== undefined) {
        const st = loadState().tickets[id];
        if (!st || st.stage === "picked") { try { d.setTicketMeta(id, { kind }); } catch {} }
      }
      // SSE 帧名 yunxiao-paired（阶段三任务 5 裁决：旧名 yunxiao-draft 沿自已退出的写草稿链，易误导；
      // 唯一消费方 web/src/App.tsx 已同步改名）——只读自动关联工单后轻拉，非决策写域
      if (/^HLKCRM-\d+$/.test(id)) d.autoPairRelated(id).then((paired) => { if (paired.length) d.emit({ type: "yunxiao-paired", pending: false }); }).catch(() => {});
      // F1：建单即自动触发 picked 分析（异步跑，不阻塞建单响应；已有产物或 busy 则跳过）
      if (!d.busyTickets.has(id) && !loadState().tickets[id]?.artifacts?.picked) {
        // picked 配置在 workflow.json 有 role=analyst，但 /pin 阶段 stage 尚是 picked，直接以 analyst 召唤
        (async () => {
          try {
            await d.runRole(id, "analyst");
            const session = d.sessions.get(`${id}:analyst`);
            if (session) await session.prompt(`分析云效需求 ${id}：用 yunxiao_call 查询工单内容与 PRD，结合代码现状产出后端设计要点（写入回复）。`);
          } catch (e: any) { d.emit({ key: `${id}:analyst`, type: "error", message: `自动分析失败: ${e.message}` }); }
        })();
      }
      return Response.json(pinned);
    },
    // 一键建独立 worktree + feature 分支（并行开发隔离；幂等）——逻辑在 core/worktree，fanout 共用
    "POST /worktree": async (req) => {
      const { id } = await req.json();
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      try { return Response.json(ensureWorktree(id)); }
      catch (e: any) {
        const msg = String(e.message ?? e);
        const status = /已部署/.test(msg) ? 409 : /创建失败/.test(msg) ? 500 : 400;
        return Response.json({ error: msg }, { status });
      }
    },
    // 清理 worktree（MR 合并后）：remove 目录 + 删分支，confirm 防误触
    "POST /worktree/cleanup": async (req) => {
      const { id, confirm } = await req.json();
      if (!confirm) return Response.json({ error: "清理 worktree 需 confirm:true" }, { status: 400 });
      const t = loadState().tickets[id];
      if (!t?.worktree) return Response.json({ error: `工单 ${id} 未钉 worktree` }, { status: 404 });
      const pname = t.project ?? d.currentWorkspace();
      const repoDir = join(WF_ROOT, "projects", pname, "repo");
      if (d.busyTickets.has(id)) return Response.json({ error: `工单 ${id} 阶段执行中` }, { status: 409 });
      const { execFileSync } = await import("node:child_process");
      try {
        execFileSync("git", ["worktree", "remove", t.worktree, "--force"], { cwd: repoDir, encoding: "utf8" });
        const branch = execFileSync("git", ["branch", "--show-current"], { cwd: t.worktree, encoding: "utf8" }).trim();
        if (branch) { try { execFileSync("git", ["branch", "-D", branch], { cwd: repoDir, encoding: "utf8" }); } catch {} }
      } catch (e: any) { return Response.json({ error: `清理失败: ${(e.stderr ?? e.message ?? "").slice(0, 200)}` }, { status: 500 }); }
      const s = loadState(); s.tickets[id]!.worktree = undefined; saveState(s);
      d.sessions.get(`${id}:developer`)?.dispose(); d.sessions.delete(`${id}:developer`);
      return Response.json({ ok: true });
    },
    "POST /meta": async (req) => {
      const { id, sprint, alias, related, archived, planStart, planEnd, yxStatus, kind, scale, contractWaiver } = await req.json();
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      // G3：scale 非法值拍 400（合法值但票已在后续阶段时由 setTicketMeta 拒绝，语义同 kind）。G-2：kind 加 bug 同款
      if (scale !== undefined && !["light", "full"].includes(scale)) return Response.json({ error: `scale 只允许 light|full（收到 ${scale}）` }, { status: 400 });
      if (kind !== undefined && !["requirement", "risk", "bug"].includes(kind)) return Response.json({ error: `kind 只允许 requirement|risk|bug（收到 ${kind}）` }, { status: 400 });
      // ponytail: related 传数组=全量替换（[] 即解除关联）；undefined=不改
      if (Array.isArray(related)) {
        const s = loadState();
        const t = s.tickets[id];
        if (!t) return Response.json({ error: `未知工单 ${id}` }, { status: 404 });
        t.related = related.map(String).filter((x: string) => s.tickets[x] && x !== id);
        t.updatedAt = new Date().toISOString();
        saveState(s);
        return Response.json(t);
      }
      // 逃生口可追责（审查意见 2）：operator 随标记落盘 + 审计台账 + 事件流，谁在何时撕开的硬闸可查
      const operator = currentOperator();
      const r = d.setTicketMeta(id, { sprint, alias, archived, planStart, planEnd, yxStatus, kind, scale, ...(contractWaiver !== undefined ? { contractWaiver, contractWaiverBy: operator, contractWaiverAt: new Date().toISOString() } : {}) });
      if (contractWaiver !== undefined) {
        audit(operator, "meta", id, `contractWaiver=${contractWaiver === true ? "true（人工确认：契约外端点为有意新增、等后端补契约）" : "false（撤除确认）"}`);
        d.emit({ key: `${id}:system`, type: "gate", operator, action: "contract-waiver", waiver: contractWaiver === true, at: new Date().toISOString() });
      }
      return Response.json(r);
    },
    // 移除工单：只摘出状态机；历史/产物留盘（防误删，真要清再说）
    "DELETE /tickets": async (req) => {
      const { id } = await req.json();
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      if (d.busyTickets.has(id)) return Response.json({ error: `工单 ${id} 阶段执行中，禁止移除` }, { status: 409 });
      const s = loadState();
      if (!s.tickets[id]) return Response.json({ error: `未知工单 ${id}` }, { status: 404 });
      delete s.tickets[id]; saveState(s);
      for (const [key, sess] of d.sessions) if (key.split(":")[0] === id) { sess.dispose(); d.sessions.delete(key); }
      return Response.json({ ok: true });
    },
    // TEAM-DEPLOY A4：工单 owner 认领/转让。缺省 owner=当前操作者（自认领）；显式传 owner=转让（软约束，不硬禁）。
    // 认领事件进事件流（gate）+ 审计；看板数据（GET /state 的 tickets[*].owner）自然携带 owner，按人筛选由前端做
    "POST /tickets/claim": async (req) => {
      const { id, owner } = await req.json();
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      const actor = currentOperator();
      const target = owner === undefined || owner === null || owner === "" ? actor : String(owner);
      try {
        const t = claimTicket(String(id), target);
        const transferred = target !== actor;
        audit(actor, "claim", String(id), `owner=${t.owner}${transferred ? `（由 ${actor} 转让）` : "（自认领）"}`);
        d.emit({ key: `${id}:system`, type: "gate", operator: actor, action: "claim", owner: t.owner, at: new Date().toISOString() });
        return Response.json({ ok: true, ticket: t, transferred });
      } catch (e: any) {
        const status = /未知工单/.test(e.message) ? 404 : 400;
        return Response.json({ error: e.message }, { status });
      }
    },
    "POST /advance": async (req) => {
      const { id, to, confirm, environment, publish } = await req.json();
      // G-1 部署编排 v1：部署环境在 deployed 闸门弹窗里选，随本请求带上来（不新增触发 API）。
      // 校验挡在状态变更之前——否则会出现「已 deployed 但发布参数是错的」（stage 不能回滚，人已拍板的记录被污染）
      if (environment !== undefined && environment !== null && typeof environment !== "string") {
        return Response.json({ error: "environment 必须是字符串（部署环境 id）" }, { status: 400 });
      }
      // v2 发布配置（PLAN-DEPLOY-CONFIG-UI）：deployed 确认可带可选 publish 块（首次发布引导一次完成：落盘+触发）。
      // 校验在 kernel（validatePublishBlock：connection 必须存在于 connections、target 非空），前端校验只是体验；
      // 校验失败 400 且不落盘不推进——publish 只在推进到 deployed 的确认里生效，别的阶段带上直接拒绝（防静默丢弃）。
      if (publish !== undefined && publish !== null && (typeof publish !== "object" || Array.isArray(publish))) {
        return Response.json({ error: "publish 必须是对象（含 connection/target，可选 envParams/params）" }, { status: 400 });
      }
      if (publish != null && to !== "deployed") {
        return Response.json({ error: "publish 块只在推进到 deployed 的确认里生效（其余阶段不接受）" }, { status: 400 });
      }
      if (to === "deployed" && typeof environment === "string" && environment.trim()) {
        const cfg = (d.deployConfig ?? loadDeployConfig)();
        const v = validateDeployEnvironment(cfg, environment.trim());
        if (!v.ok) return Response.json({ error: v.error }, { status: 400 });
      }
      if (to === "deployed" && publish != null) {
        const cfg = (d.deployConfig ?? loadDeployConfig)();
        const pv = validatePublishBlock(cfg, publish);
        if (!pv.ok) return Response.json({ error: pv.error }, { status: 400 });
      }
      const advOpts: { environment?: string; publish?: PublishBlock } = {};
      if (typeof environment === "string" && environment.trim()) advOpts.environment = environment.trim();
      if (publish != null && to === "deployed") advOpts.publish = publish as PublishBlock;
      try {
        const r = await d.advance(id, to, confirm, Object.keys(advOpts).length ? advOpts : undefined);
        // 风险票定性回修（done → developing）：advance 已把修码指令入队 developer WAL；路由层负责把队列真正送达。
        // 5019 实况的第二段坑：fixLoop 常发生在人还没跟 developer 对过话的时候（诊断是 riskbot 跑的），
        //   sessions.get(devKey) 为 undefined → 此前静默跳过，注入滞留队列+WAL 直到重启回灌，「自动注入」从未送达。
        //   现在会话不存在则先召唤（runRole 只建会话不 prompt；developer 绑定阶段与回退后 stage 一致，门控自然过；
        //   召唤失败不阻断：注入留队列+WAL，人工介入，与「无定性报告」同一降级路径）。
        // 会话忙碌不跳过：drainQueue 自带 waitForIdle + draining 去重（/prompt 忙碌路径同样直接 drain），本轮结束按序发出。
        const devKey = `${id}:developer`;
        if (to === "developing" && d.pendingQueue(devKey).length) {
          let sess = d.sessions.get(devKey);
          if (!sess) {
            try { await d.runRole(id, "developer"); sess = d.sessions.get(devKey); }
            catch (e: any) { console.error(`[fixLoop] ${id} developer 会话召唤失败，注入留队列+WAL（人工介入）:`, e?.message ?? e); }
          }
          if (sess) d.drainQueue(devKey, sess);
        }
        return Response.json(r);
      }
      catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    // v7-F7 一键回修
    "POST /repair": async (req) => {
      const { id } = await req.json();
      if (!d.repairTicket) return Response.json({ error: "repairTicket 未注入" }, { status: 500 });
      try { return Response.json(await d.repairTicket(id)); }
      catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    // v7-O2 单文件 diff（只读 git diff -- path；path 由 execFileSync 传参不经 shell）
    "GET /worktree/diff": (req) => {
      const u = new URL(req.url);
      const id = u.searchParams.get("id") ?? "";
      const path = u.searchParams.get("path") ?? "";
      if (!id || !path || path.includes("..") || path.startsWith("/")) return Response.json({ error: "id 与相对 path 必填，禁止越界" }, { status: 400 });
      const t = loadState().tickets[id];
      if (!t?.worktree || !existsSync(t.worktree)) return Response.json({ error: "工单未钉 worktree" }, { status: 400 });
      try {
        const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
        const diff = execFileSync("git", ["diff", "--", path], { cwd: t.worktree, encoding: "utf8", timeout: 10_000, maxBuffer: 512 * 1024 });
        return Response.json({ path, diff });
      } catch (e: any) { return Response.json({ error: String(e.message ?? e).slice(0, 200) }, { status: 400 }); }
    },
    "POST /stop": async (req) => {
      const { id, role } = await req.json();
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      const session = d.sessions.get(key);
      if (!session) return Response.json({ error: "无活跃会话" }, { status: 404 });
      d.watchStop(key);
      if (!session.agent.state.isStreaming) { if (d.pendingQueue(key).length) d.pauseQueue(key); return Response.json({ ok: true, stopped: false }); }
      // ponytail: abort 等 idle 可能永等（provider 连接挂死不回包也不断开）——5s 竞速，超时强杀会话兜底
      d.markAborted(key); // 先标记再 abort：agent_end 先于 agent_settled 到达，收尾判定依赖本地标记（1.8 才有 settled.aborted）
      const aborted = Promise.race([
        session.abort().then(() => true),
        new Promise<false>((r) => setTimeout(() => r(false), 5_000)),
      ]).then((ok) => { if (!ok) d.disposeSession(key); return ok; });
      await aborted;
      if (d.pendingQueue(key).length) d.pauseQueue(key); // 停止=中断当前轮；有排队才暂停（空队列的暂停会让后续消息静默滞留）
      return Response.json({ ok: true, stopped: true, queuePaused: d.pendingQueue(key).length > 0 });
    },
});
