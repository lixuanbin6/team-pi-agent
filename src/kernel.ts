// kernel.ts — 团队 pi-agent：工单状态机 × 角色门控 × 会话钉 worktree
// 设计文档: docs/DESIGN.md。分层：kernel(本文件，装配层) ← core(域模块：agent/channels/history/tickets/paths/workflow/scheduler/provider-store/skills/workspace/bus) ← routes(HTTP 域路由) ← pi SDK(引擎)
// P0 重构后本文件只保留：装配（routes 合并 + Bun.serve + 启动钩子）、setTicketMeta、workspace 单例桥、兼容再导出。
import "./load-env";
import { join } from "node:path";
import { contentType, uiFile } from "./static-ui";
import { memCfgOf, type MemCfg } from "./memory";
import { PORT, UI_ROOT, MEMORY_GLOBAL_FILE } from "./core/paths";
import { getCurrentWorkspace, setCurrentWorkspace, workspaceFile, initialWorkspace } from "./core/workspace";
import { initDecisionGate } from "./core/decision-gate";
import { expirePendingAsks } from "./core/ask-gate";
import { serviceNow } from "./core/decision-store";
import { WF_ROOT } from "./core/paths";
import { loadState, saveState, type Ticket } from "./core/tickets";
import type { Stage } from "./core/workflow";
import { emit, REQUEST_ID_HEADER, newRequestId, normalizeRequestId, runWithRequestId } from "./core/bus";
import { authGate, runWithOperator, authMode } from "./core/auth";
import * as agent from "./core/agent";
import { runTask, startScheduler, startChannels } from "./core/channels";
import { channelsRoutes } from "./routes/channels";
import { classifyPinDescribe } from "./pin-suggest";
import { classifyDispatch, dispatchEnabled } from "./core/dispatch"; // G-R1 对话智能路由（灰度：DISPATCH_ENABLED）
import { startAgentsBackupWatch } from "./core/agents-backup"; // PLAN-AGENTS-WS 阶段 3：agent 工作区每日自动快照（指纹未变跳过）
import { startMemoryGcWatch } from "./core/memory-gc"; // PLAN-MEMORY-LIFECYCLE：记忆生命周期 GC（默认干跑只报告）
import { metaRoutes } from "./routes/meta";
import { historyRoutes } from "./routes/history";
import { ticketsRoutes } from "./routes/tickets";
import { deployRoutes } from "./routes/deploy";
import { agentsWsRoutes } from "./routes/agents-ws";
import { capabilitiesRoutes } from "./routes/capabilities";
import { adminRoutes } from "./routes/admin";
import { yunxiaoRoutes } from "./routes/yunxiao";
import { agentRoutes } from "./routes/agent";
import { fanoutRoutes } from "./routes/fanout";
import { convsRoutes } from "./routes/convs";
import { decisionsRoutes } from "./routes/decisions"; // 统一决策阶段二·任务 4：决策 REST API
import { authRoutes } from "./routes/auth";
import { adminUserRoutes } from "./routes/admin-users";
import { installSecretBridge } from "./core/secret-resolver";
import { secretRoutes } from "./routes/admin-secrets";
import { workflowConfigRoutes } from "./routes/workflow-config";
import { pluginsRoutes, mcpServerToolsRoute } from "./routes/plugins";
import { runnerRoutes } from "./routes/runner"; // 模式 C H1：runner 注册/心跳/清单
import { dispatcherRoutes } from "./routes/dispatcher"; // 模式 C H4：中心任务派发器（手动推单/队列看板/过期重派）
import { startDispatchLoop, dispatchPushEnabled } from "./core/dispatcher"; // H4：派发循环（灰度默认关）
import { withRouteParam } from "./routes/types";
import { checkPluginUpdates, type PluginUpdateInfo } from "./core/plugins";

// 兼容面保持：kernel-exports.test / 桌面壳仍从 kernel 取这些名字
export { normalizeHistory } from "./core/history";
export { isGlobalTicket, pinWorktree } from "./core/tickets";
export { listProviders } from "./core/provider-store";
export { advance } from "./core/agent";

const memCfgCurrent = (): MemCfg | null => memCfgOf(MEMORY_GLOBAL_FILE, workspaceFile());

// 工单属性直改（sprint 等元数据；不碰 stage——状态机唯一入口是 advance）
export function setTicketMeta(id: string, patch: { sprint?: string; alias?: string; archived?: boolean; planStart?: string; planEnd?: string; yxStatus?: string; kind?: "requirement" | "risk" | "bug"; scale?: "light" | "full"; contractWaiver?: boolean; contractWaiverBy?: string; contractWaiverAt?: string }): Ticket {
  if (!id || id === "undefined") throw new Error(`无效工单 id（收到 ${JSON.stringify(id)}）`);
  const s = loadState();
  const t = s.tickets[id] ?? { id, stage: "picked" as Stage, updatedAt: "" };
  if (patch.sprint !== undefined) t.sprint = patch.sprint || undefined;
  if (patch.alias !== undefined) t.alias = patch.alias || undefined;
  // ponytail: 计划起止/云效状态镜像——本地直编字段，UI 行内可改
  if (patch.planStart !== undefined) t.planStart = patch.planStart || undefined;
  if (patch.planEnd !== undefined) t.planEnd = patch.planEnd || undefined;
  if (patch.yxStatus !== undefined) t.yxStatus = patch.yxStatus || undefined;
  // 工单类型标记：只允许 picked 阶段设置/改判（定性完成后身份不可变——排查与修复共用一票，回改会污染已产出的报告口径）。
  // G-2：kind=bug 缺陷修复快车道（阶段分流取 cfg.bug 节）；requirement 为缺省语义不落盘（state.json 不留冗余，向后兼容旧票）
  if (patch.kind !== undefined) {
    if (!["requirement", "risk", "bug"].includes(patch.kind)) throw new Error(`kind 只允许 requirement|risk|bug（收到 ${patch.kind}）`);
    if (t.stage !== "picked") throw new Error(`kind 只允许在 picked 阶段设置（当前 ${t.stage}）`);
    (t as { kind?: string }).kind = patch.kind === "risk" || patch.kind === "bug" ? patch.kind : undefined;
  }
  // G3 工单规模分档：只允许 picked 阶段设置/改判（中途改档会与已产出物脱节——半路 light 升 full，
  // 已跳过的云效任务/腾讯文档补不回来）。full 为缺省语义不落盘（state.json 不留冗余，向后兼容旧票）
  if (patch.scale !== undefined) {
    if (!["light", "full"].includes(patch.scale)) throw new Error(`scale 只允许 light|full（收到 ${patch.scale}）`);
    if (t.stage !== "picked") throw new Error(`scale 只允许在 picked 阶段设置（当前 ${t.stage}）`);
    (t as { scale?: string }).scale = patch.scale === "light" ? "light" : undefined;
  }
  // P3 契约硬闸逃生口：人工确认「契约外端点为有意新增、等后端补契约」——done 硬闸不据此 FAIL。
  // 不限阶段：常规路径就是 done 被硬闸判 FAIL 后人工复核、补标、重推 done。true 落盘 / 其他值清除（显式双向，同 kind/scale 风格）
  // 可追责（审查意见 2）：确认人 + 时间随标记落盘；撤除只刷新时间不清确认人（工单台账保留原确认人）
  if (patch.contractWaiver !== undefined) {
    (t as { contractWaiver?: boolean }).contractWaiver = patch.contractWaiver === true ? true : undefined;
    const tw = t as { contractWaiverAt?: string; contractWaiverBy?: string };
    tw.contractWaiverAt = patch.contractWaiverAt ?? new Date().toISOString();
    if (patch.contractWaiverBy !== undefined) tw.contractWaiverBy = patch.contractWaiverBy || undefined;
  }
  // ponytail: 归档=看板摘除+worktree 释放（分支/远端保留——上线的活儿随时可能要翻）
  if (patch.archived !== undefined && !t.archived && patch.archived && t.worktree) {
    try {
      const repoDir = join(WF_ROOT, "projects", t.project ?? getCurrentWorkspace(), "repo");
      const { execFileSync } = require("node:child_process");
      execFileSync("git", ["worktree", "remove", t.worktree, "--force"], { cwd: repoDir, encoding: "utf8" });
      const branch = execFileSync("git", ["branch", "--show-current"], { cwd: t.worktree, encoding: "utf8" }).trim();
      if (branch) { try { execFileSync("git", ["branch", "-D", branch], { cwd: repoDir }); } catch {} }
      t.worktree = undefined;
      agent.sessions.get(`${id}:developer`)?.dispose(); agent.sessions.delete(`${id}:developer`);
    } catch {} // ponytail: worktree 已被手动删过等场景——归档照常，不因清理失败卡死
  }
  if (patch.archived !== undefined) t.archived = patch.archived || undefined;
  t.updatedAt = new Date().toISOString();
  s.tickets[id] = t; saveState(s);
  return t;
}

// G7 #5：插件升级检测定时器——每周查 npm registry（dist-tag latest vs 已装版本），有新版写 notice
// （复用 G4 的 SSE 提示通道 + activity 台账）。只提醒不自动升：POST /plugins/upgrade 人工确认后才动。
// 注意：必须位于 import.meta.main 块之前——main 块启动时同步调用本函数，let 声明若在块后是 TDZ（真机自验实锤）。
let pluginUpdateTimer: ReturnType<typeof setInterval> | null = null;
export function startPluginUpdateWatch(intervalMs = 7 * 86_400_000): void {
  if (pluginUpdateTimer) return;
  const check = async () => {
    try {
      const updates = await checkPluginUpdates();
      const available = updates.filter((u: PluginUpdateInfo) => u.updateAvailable);
      if (available.length) {
        emit({ type: "notice", message: `插件升级可用：${available.map((u) => `${u.name} ${u.installed ?? "-"} → ${u.latest}`).join("、")}（只提醒不自动升，POST /plugins/upgrade 人工确认）`, plugins: available });
        console.log(`[plugins] 升级提醒：${available.map((u) => u.name).join("、")}`);
      } else if (updates.some((u) => u.error)) {
        console.warn(`[plugins] 升级检测部分失败：${updates.filter((u) => u.error).map((u) => `${u.name}(${u.error})`).join("、")}`);
      }
    } catch (e) { console.error("[plugins] 升级检测失败（下轮重试）:", (e as Error).message); }
  };
  pluginUpdateTimer = setInterval(() => { void check(); }, intervalMs);
  setTimeout(() => { void check(); }, 30_000).unref?.(); // 启动后 30s 首检（不阻塞启动）
}
export function stopPluginUpdateWatchForTest(): void { if (pluginUpdateTimer) { clearInterval(pluginUpdateTimer); pluginUpdateTimer = null; } }

// ---------- HTTP（装配：域路由合并；仅 agent 三条 + 渠道保存保留在 kernel）----------
const routes: Record<string, (req: Request) => Promise<Response> | Response> = {
    // P0-a/P0-b：meta 17 + history 7 + tickets 14 + admin 25 + yunxiao 2（children/yxsync）；P0-c：agent 3（events/ask/prompt）
    ...metaRoutes({
      currentWorkspace: () => getCurrentWorkspace(),
      workspaceFile,
      memCfgCurrent,
    }),
    ...historyRoutes({
      sessions: agent.sessions,
      busyList: agent.busyList,
      pendingQueue: agent.pendingQueue,
      isQueuePaused: agent.isQueuePaused,
      currentWorkspace: () => getCurrentWorkspace(),
      agentsSnapshot: agent.agentsSnapshot,
    }),
    ...ticketsRoutes({
      sessions: agent.sessions, busyTickets: agent.busyTickets,
      lastReplyOf: agent.lastReplyOf, lastErrorOf: agent.lastErrorOf,
      pendingQueue: agent.pendingQueue, watchStop: agent.watchStop, markAborted: agent.markAborted, disposeSession: agent.disposeSession,
      removeQueued: agent.removeQueued,
      clearQueued: agent.clearQueued, pauseQueue: agent.pauseQueue, resumeQueue: agent.resumeQueue, drainQueue: agent.drainQueue,
      advance: agent.advance, runRole: agent.runRole, autoPairRelated: agent.autoPairRelated,
      emit, setTicketMeta,
      pinClassify: classifyPinDescribe, // P2.3 pin 智能拆票：LLM 建议通道（llm-client 复用现有 provider 配置）
      currentWorkspace: () => getCurrentWorkspace(),
      workspaceFile,
      repairTicket: agent.repairTicket,
    }),
    // G-1 部署编排：只读查询（启用状态/环境选项 + 单票最近发布）；触发仍走 POST /advance confirm 流
    ...deployRoutes(),
    // PLAN-AGENTS-WS 阶段 1：agent 工作区产品化 CRUD + scripts/prompts 文件管理（kernel 可变状态经 deps 注入防环；流式判定现场读会话表）
    ...agentsWsRoutes({
      currentWorkspace: () => getCurrentWorkspace(),
      setCurrentWorkspace,
      reloadSessions: agent.reloadSessions,
      streamingSessions: () => [...agent.sessions.entries()].filter(([, s]) => s.agent.state.isStreaming).map(([k]) => k),
    }),
    // G-T1 能力矩阵：三方能力元数据（边界/接缝/护栏）× roles.json 授权反查，只读展示与审计视角
    ...capabilitiesRoutes(),
    ...adminRoutes({
      currentWorkspace: () => getCurrentWorkspace(),
      setCurrentWorkspace,
      workspaceFile,
      reloadSessions: agent.reloadSessions, testMcp: agent.testMcp,
      disposeSessionsOfRole: (roleName: string, opts?: { skipStreaming?: boolean }) => agent.disposeSessionsOfRole(roleName, opts),
      disposeSessionsOfRoles: (roleNames: string[], opts?: { skipStreaming?: boolean }) => agent.disposeSessionsOfRoles(roleNames, opts),
      refreshProviderModelsAndReload: agent.refreshProviderModelsAndReload,
      runTask, memCfgCurrent,
    }),
    ...yunxiaoRoutes({
      yxChildCache: agent.yxChildCache,
      syncYunxiaoStatus: agent.syncYunxiaoStatus,
      ticketOf: (id: string) => loadState().tickets[id],
    }),
    // G-R1 对话智能路由：灰度开关 DISPATCH_ENABLED=1 才挂判定器（不挂 = 独立对话零行为变化）
    ...agentRoutes({
      ag: agent,
      ...(dispatchEnabled() ? { dispatch: { classify: (m: string) => classifyDispatch(m) } } : {}),
    }),
    ...fanoutRoutes(),
    ...convsRoutes(),
    ...channelsRoutes(),
    ...decisionsRoutes(),
    ...authRoutes(), ...adminUserRoutes(), ...secretRoutes(), ...workflowConfigRoutes(),
    ...pluginsRoutes({ disposeSessionsOfRoles: (roleNames, opts) => agent.disposeSessionsOfRoles(roleNames, opts) }),
    // 模式 C H1：runner 注册表（中心知道谁在线/能执行什么；远程下发属 H2）
    ...runnerRoutes(),
    // 模式 C H4：中心任务派发器（把待执行工单主动推给在线 Runner；operator 闸，非豁免路径）
    ...dispatcherRoutes(),
    // G7 动态参数路由：GET /mcp/servers/:name/tools（路由表是精确键，参数在 fetch 里解析后经 WeakMap 传递）
    "GET /mcp/servers/:name/tools": mcpServerToolsRoute({ disposeSessionsOfRoles: (roleNames, opts) => agent.disposeSessionsOfRoles(roleNames, opts) }),
};

// Task 0 安全网：路由清单快照出口（scripts/snapshot-routes.ts 消费；拆分前后 diff 必须一致）
export const routeKeys = () => Object.keys(routes).sort();

if (import.meta.main) {
  // --selftest 兼容入口（自检实现随 agent 核心迁至 core/agent.selfTest）
  if (process.argv.includes("--selftest")) { await agent.selfTest(); process.exit(0); }
  // 监听地址：默认只绑回环。内核 REST 无鉴权（/prompt、/advance、/roles/save、/providers 都能改状态与密钥），
   // 此前绑 "::"（全接口）= 同一局域网内任何机器都能调用（实测 192.168.10.46:9800/agents 返回 200）。
   // Electron 壳用的是 127.0.0.1；浏览器用 localhost 也能连（Bun fetch 会从 ::1 自动回落 IPv4，实测 0–2ms）。
   // 确有局域网访问需求时显式开启：TEAM_PI_BIND=0.0.0.0（或 "::"），并自行在防火墙/反代层加访问控制。
   const bind = process.env.TEAM_PI_BIND || "127.0.0.1";
   if (bind !== "127.0.0.1" && bind !== "::1" && bind !== "localhost") {
     console.warn(`[kernel] 监听 ${bind}：内核接口无鉴权，局域网内任何机器都可调用。仅建议在受控网络下使用。`);
   }
   // TEAM-DEPLOY A1：鉴权模式横幅（off / bootstrap=无 operators.json / on）
   const mode = authMode();
   if (mode === "on") console.log(`[auth] 鉴权已开启（operators.json）；无 token 请求一律 401。`);
   else if (mode === "bootstrap") console.warn(`[auth] TEAM_PI_AUTH 未关闭但 operators.json 缺失/无有效条目——鉴权未生效（单人模式）。创建 ${WF_ROOT}/operators.json（[{name,token}]，权限 600）后自动开启。`);
   else console.log(`[auth] TEAM_PI_AUTH=off，鉴权关闭（单人调试模式）。`);
  Bun.serve({
    port: PORT,
    hostname: bind,
    // prompt/advance 是长请求（agent 生成数分钟），Bun 默认 idleTimeout 10s 会掐断连接（"自动断卡"根因）
    idleTimeout: 255, // Bun 上限 255s；SSE 有 15s keepAlive 不受影响
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/") return Response.redirect(`${url.origin}/ui/`, 302);
      if (url.pathname.startsWith("/ui")) {
        const file = uiFile(UI_ROOT, url.pathname);
        if (!file) return new Response("invalid path", { status: 400 });
        const asset = Bun.file(file);
        return await asset.exists() ? new Response(asset, { headers: { "content-type": contentType(file), "cache-control": file.endsWith("index.html") ? "no-cache" : "public, max-age=31536000, immutable" } }) : new Response("not found", { status: 404 });
      }
      const key = `${req.method} ${url.pathname}`;
      // TEAM-DEPLOY A1：鉴权闸（鉴权 on 时无/错 token 401；静态 UI 与 /auth/login 豁免）。
      // 操作者经 AsyncLocalStorage 注入请求上下文：advance 审计/分支命名/runRole 凭据解析全链路可取。
      const gate = authGate(req.method, url.pathname, req);
      if (!gate.pass) return gate.response;
      let pathReq = req;
      let h = routes[key];
      if (!h) {
        // G7 动态参数路由：GET /mcp/servers/:name/tools
        const m = /^\/mcp\/servers\/([^/]+)\/tools$/.exec(url.pathname);
        if (m && req.method === "GET") {
          const named = routes["GET /mcp/servers/:name/tools"];
          if (named) { h = named; pathReq = withRouteParam(req, "name", decodeURIComponent(m[1])); }
        }
        // PC-1 4.3 动态参数路由：POST /commands/:name（扩展斜杠命令执行）
        const c = /^\/commands\/([^/]+)$/.exec(url.pathname);
        if (c && req.method === "POST") {
          const named = routes["POST /commands/:name"];
          if (named) { h = named; pathReq = withRouteParam(req, "name", decodeURIComponent(c[1])); }
        }
        // D-1 动态参数路由：POST /admin/users/:name/{role,disable,password}（成员管理；admin 校验在 route 内）
        const au = /^\/admin\/users\/([^/]+)\/(role|disable|password)$/.exec(url.pathname);
        if (au && req.method === "POST") {
          const named = routes[`POST /admin/users/:name/${au[2]}`];
          if (named) { h = named; pathReq = withRouteParam(req, "name", decodeURIComponent(au[1])); }
        }
        // C-2 动态参数路由：GET /client/download/:file（桌面客户端安装包分发；文件名白名单在 route 内）
        const cf = /^\/client\/download\/([^/]+)$/.exec(url.pathname);
        if (cf && req.method === "GET") {
          const named = routes["GET /client/download/:file"];
          if (named) { h = named; pathReq = withRouteParam(req, "file", decodeURIComponent(cf[1])); }
        }
        // G-1 动态参数路由：GET /deploy/:ticketId（单票最近发布状态；/deploy/config 是精确键，已在上方命中）
        const dp = /^\/deploy\/([^/]+)$/.exec(url.pathname);
        if (dp && req.method === "GET") {
          const named = routes["GET /deploy/:ticketId"];
          if (named) { h = named; pathReq = withRouteParam(req, "ticketId", decodeURIComponent(dp[1])); }
        }
        // PLAN-DEPLOY-CONFIG-UI 动态参数路由：GET /projects/:ws/publish（项目发布块读取，看板/设置面展示）
        const pp = /^\/projects\/([^/]+)\/publish$/.exec(url.pathname);
        if (pp && req.method === "GET") {
          const named = routes["GET /projects/:ws/publish"];
          if (named) { h = named; pathReq = withRouteParam(req, "ws", decodeURIComponent(pp[1])); }
        }
        // 统一决策阶段二·任务 4 动态参数路由：GET /decisions/:id、POST /decisions/:id/answers、POST /decisions/:id/cancel
        const dd = /^\/decisions\/([^/]+)$/.exec(url.pathname);
        if (dd && req.method === "GET") {
          const named = routes["GET /decisions/:id"];
          if (named) { h = named; pathReq = withRouteParam(req, "id", decodeURIComponent(dd[1])); }
        }
        const da = /^\/decisions\/([^/]+)\/answers$/.exec(url.pathname);
        if (da && req.method === "POST") {
          const named = routes["POST /decisions/:id/answers"];
          if (named) { h = named; pathReq = withRouteParam(req, "id", decodeURIComponent(da[1])); }
        }
        const dc = /^\/decisions\/([^/]+)\/cancel$/.exec(url.pathname);
        if (dc && req.method === "POST") {
          const named = routes["POST /decisions/:id/cancel"];
          if (named) { h = named; pathReq = withRouteParam(req, "id", decodeURIComponent(dc[1])); }
        }
        // 统一决策阶段三·任务 2 动态参数路由：POST /decisions/:id/approve、POST /decisions/:id/run
        const dap = /^\/decisions\/([^/]+)\/approve$/.exec(url.pathname);
        if (dap && req.method === "POST") {
          const named = routes["POST /decisions/:id/approve"];
          if (named) { h = named; pathReq = withRouteParam(req, "id", decodeURIComponent(dap[1])); }
        }
        const dr = /^\/decisions\/([^/]+)\/run$/.exec(url.pathname);
        if (dr && req.method === "POST") {
          const named = routes["POST /decisions/:id/run"];
          if (named) { h = named; pathReq = withRouteParam(req, "id", decodeURIComponent(dr[1])); }
        }
      }
      // 请求 id：客户端带了形态合规的就沿用，否则生成一个。本次请求期间发出的所有 SSE 帧/台账行都带 rid，
      // 响应头原样回传——从浏览器网络面板或日志任意一头都能把整条链路对上。
      const rid = normalizeRequestId(req.headers.get(REQUEST_ID_HEADER)) ?? newRequestId();
      const res = await runWithRequestId(rid, () => runWithOperator(gate.operator, () => h ? h(pathReq) : Promise.resolve(new Response("not found", { status: 404 }))));
      const headers = new Headers(res.headers);
      headers.set(REQUEST_ID_HEADER, rid);
      // 只换头、不碰 body：SSE 的流式响应重新包一层会破坏流式
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    },
  });
  // ponytail: 单进程长驻兜底——一个漏网异步炸弹只记日志+发 SSE，不带走 9800
  process.on("uncaughtException", (e) => { console.error("[uncaught]", e); emit({ type: "error", message: `kernel 异常：${e.message}` }); });
  process.on("unhandledRejection", (e: any) => { console.error("[unhandledRejection]", e?.message ?? e); emit({ type: "error", message: `kernel 未处理拒绝：${e?.message ?? e}` }); });
  console.log(`team-pi-agent kernel → http://${bind === "::" || bind === "0.0.0.0" ? "localhost" : bind}:${PORT}（监听 ${bind}）`);
  setCurrentWorkspace(initialWorkspace());
  // 统一决策阶段二·任务 3：kernel 以服务身份领取决策写闸（重启凭死 pid 领取遗留锁）
  const gateRes = initDecisionGate(getCurrentWorkspace());
  if (!gateRes.ok) console.warn(`[decision] 决策写闸未就绪（${gateRes.reason}）：决策写 API 将 503，只读不受限`);
  installSecretBridge(); // D-2：凭据保险箱桥——jiti extensions（云效/腾讯文档）经此读团队设置
  agent.restorePendingFromWal(); // v11：排队消息 WAL 回灌（kernel 重启不丢插话）
  // v11 M2：空闲会话回收（默认 10min，AGENT_IDLE_REAP_MS 可调；每分钟扫一次）
  setInterval(() => { try { const reaped = agent.reapIdleSessions(); if (reaped.length) console.log(`[reap] 空闲会话回收 ${reaped.join("、")}`); } catch { } }, 60_000);
  await startChannels();
  startScheduler();
  // C4：过期释放 ask_user 等待（48h 期限）——每 60s 扫一次，与空闲回收 tick 同级
  setInterval(() => { try { expirePendingAsks(serviceNow()); } catch {} }, 60_000);
  startPluginUpdateWatch();
  startAgentsBackupWatch(); // 每日快照：首轮延迟 30s（不阻塞启动）；指纹未变跳过，同 startPluginUpdateWatch 模式
  startMemoryGcWatch(); // 每日记忆 GC：首轮延迟 30s；首版只报告不删（干跑防误杀），TEAM_PI_MEMORY_GC_APPLY=1 才真删（备份先行）
  // 模式 C H4：任务派发器（灰度 TEAM_PI_DISPATCH_ENABLED 默认关——关则不拉循环，零开销零行为变化）
  if (dispatchPushEnabled()) {
    startDispatchLoop();
    console.log(`[dispatch] 任务派发器已启用——派发循环已启动（间隔 ${process.env.DISPATCH_INTERVAL_MS ?? 2000}ms；工单进 developing 自动入队需另开 TEAM_PI_DISPATCH_AUTO=1）`);
  }
}

