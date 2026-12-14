// deploy.ts — 发布配置域路由（部署编排 v2，PLAN-DEPLOY-CONFIG-UI §2）
//
//   GET  /deploy/config           设置面/看板读连接+环境（脱敏：hasToken 布尔 + user 尾 4 位，token 零返回）
//   PUT  /deploy/config           保存连接与环境；可选 credentials{connection,user,token} → 凭据文件合并写（600）
//   GET  /deploy/jobs?connection= 代理拉该连接的 job 清单（适配器可选能力；错误三分类人话）
//   POST /deploy/test-connection  真实调发布后端验连通+认证；可测已存连接或临时 url/user/token（保存前测试）
//   GET  /deploy/:ticketId        单票最近一次发布状态 + 发布事件史（看板徽标详情）
//   GET  /projects/:ws/publish    读项目 publish 块（看板/设置面展示）
//
// 安全纪律：token/user 明文不出现在任何响应体/审计/console（凭据只落凭据文件 600；回显只有 hasToken+尾4位）。
// 写纪律：PUT 是「保存配置」不是「触发发布」——触发仍只有 POST /advance confirm 一个人口。
import { loadState } from "../core/tickets";
import { deployConfigFile } from "../core/paths";
import { auditHere } from "../core/audit";
// 统一从 index 出口引入（副作用拉起内置适配器自注册——否则 registered/适配器查找恒为空）
import {
  loadDeployConfig, saveDeployConfig, deployEnvironments, validateDeployConfigInput, validatePublishBlock,
  listDeployAdapters, getDeployAdapter, loadPublishBlock, credSummary, sanitizeOptionsForClient,
  mergeCredFile, testConnection as jenkinsTestConnection, deployingTickets, isDeploying,
  type DeployConfig,
} from "../core/deploy/index";
import { routeParam, type RouteTable } from "./types";

export interface DeployRouteDeps {
  /** 发布配置读取（缺省 loadDeployConfig；单测注入替身，不依赖真实 deploy.json） */
  config?: () => DeployConfig | null;
  /** PUT 的落盘目标（缺省 deployConfigFile()；单测指向临时文件） */
  configFile?: () => string;
  /** 测试连接实现（缺省 jenkins testConnection；单测注入替身） */
  testConnection?: (input: { url?: string; user?: string; token?: string; options?: Record<string, unknown>; confFile?: string }) => Promise<{ ok: boolean; httpStatus?: number; latencyMs: number; jobCount?: number; error?: string }>;
}

const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const asStr = (v: unknown): string => (typeof v === "string" ? v : "");

/** GET/PUT 共用的脱敏响应体：token 零出现，user 只有尾 4 位（***eone），hasToken 布尔给「已配置」提示 */
const maskedConfigBody = (cfg: DeployConfig | null) => {
  const conns = cfg?.connections ?? {};
  const names = Object.keys(conns);
  const firstAdapter = names.length ? asStr(conns[names[0]].adapter).trim() : "";
  return {
    enabled: names.some((n) => asStr(conns[n]?.adapter).trim()),
    // 兼容字段（v1 单连接语义；看板弹窗文案用，WebUI 阶段 2 收编进 connections 展示）
    adapter: firstAdapter || null,
    registered: firstAdapter ? listDeployAdapters().includes(firstAdapter) : false,
    environments: deployEnvironments(cfg),
    connections: Object.fromEntries(names.map((n) => {
      const c = conns[n];
      const s = credSummary(c.options);
      return [n, { adapter: asStr(c.adapter).trim(), options: sanitizeOptionsForClient(c.options), hasToken: s.hasToken, userMasked: s.userMasked }];
    })),
  };
};

export const deployRoutes = (d: DeployRouteDeps = {}): RouteTable => ({
  "GET /deploy/config": () => Response.json(maskedConfigBody((d.config ?? loadDeployConfig)())),

  "PUT /deploy/config": async (req) => {
    let body: unknown;
    try { body = await req.json(); } catch { return Response.json({ error: "请求体必须是 JSON" }, { status: 400 }); }
    const v = validateDeployConfigInput(body);
    if (!v.ok) return Response.json({ error: v.error }, { status: 400 });
    const cfg = v.cfg;
    const bodyObj = isPlainObj(body) ? body : {};

    // credentials 分支（可选）：{connection, user?, token?} —— 空值 = 不更新对应键（脱敏回显「留空不更新」语义）
    const rawCreds = isPlainObj(bodyObj.credentials) ? bodyObj.credentials : null;
    const credConnName = rawCreds ? asStr(rawCreds.connection).trim() : "";
    const credUser = rawCreds ? asStr(rawCreds.user) : "";
    const credToken = rawCreds ? asStr(rawCreds.token) : "";
    if (rawCreds && !credConnName) return Response.json({ error: "credentials.connection 不能为空（凭据写到哪条连接的凭据文件）" }, { status: 400 });
    if (rawCreds && cfg.connections && !cfg.connections[credConnName]) return Response.json({ error: `credentials.connection ${credConnName} 不在本次保存的 connections 里` }, { status: 400 });
    const wantsCredWrite = Boolean(rawCreds && (credUser.trim() || credToken.trim()));

    const file = (d.configFile ?? deployConfigFile)();
    try {
      // 先写凭据文件（fail-fast：两步都不半截——凭据写失败时配置也不落盘，避免「配置指到没写成的凭据」）
      let credInfo: ReturnType<typeof mergeCredFile> | null = null;
      if (wantsCredWrite) {
        const conn = cfg.connections![credConnName];
        credInfo = mergeCredFile({
          path: asStr(conn.options?.credFile).trim(), // 空 = 适配器缺省凭据文件（expandConfPath 内部兜底）
          patch: { url: asStr(conn.options?.url).trim(), user: credUser.trim(), token: credToken.trim() },
        });
      }
      // poll 不在 PUT 表单里：读盘上现值保留（全量替换只针对 connections/environments）
      const prev = loadDeployConfig(file);
      saveDeployConfig(file, { ...cfg, ...(prev?.poll ? { poll: prev.poll } : {}) });
      auditHere("deploy.config.save", file, `connections=${Object.keys(cfg.connections ?? {}).join("、") || "无"} environments=${(cfg.environments ?? []).length}${credInfo ? ` 凭据已写入 ${credInfo.path}（更新键：${credInfo.updatedKeys.join("、")}${credInfo.created ? "；新建" : ""}）` : ""}`);
      return Response.json({ ok: true, saved: file, ...maskedConfigBody(loadDeployConfig(file)) });
    } catch (e: any) {
      return Response.json({ error: `保存失败：${e?.message ?? e}` }, { status: 400 });
    }
  },

  "GET /deploy/jobs": async (req) => {
    const connName = new URL(req.url).searchParams.get("connection")?.trim() ?? "";
    if (!connName) return Response.json({ error: "connection 参数必填（?connection=jenkins-dev）" }, { status: 400 });
    const cfg = (d.config ?? loadDeployConfig)();
    const conn = cfg?.connections?.[connName];
    if (!conn) return Response.json({ error: `连接 ${connName} 未定义——先在「发布配置」里保存连接` }, { status: 404 });
    const adapter = getDeployAdapter(asStr(conn.adapter).trim());
    if (!adapter) return Response.json({ error: `连接 ${connName} 的适配器 ${conn.adapter} 未注册（已注册：${listDeployAdapters().join("、") || "无"}）` }, { status: 400 });
    if (typeof adapter.jobs !== "function") return Response.json({ error: `适配器 ${conn.adapter} 不支持拉取 job 清单——目标名请手输` }, { status: 400 });
    try {
      const jobs = await adapter.jobs({ options: conn.options });
      return Response.json({ ok: true, connection: connName, jobs });
    } catch (e: any) {
      return Response.json({ ok: false, connection: connName, error: e?.message ?? String(e) }, { status: 502 });
    }
  },

  "POST /deploy/test-connection": async (req) => {
    let body: Record<string, unknown> = {};
    try { body = (await req.json()) as Record<string, unknown>; } catch { /* 空体/非 JSON 按 {} 处理（测已存连接可以不带体） */ }
    const cfg = (d.config ?? loadDeployConfig)();
    const connName = asStr(body.connection).trim();
    let options: Record<string, unknown> | undefined;
    let label: string;
    const tempUrl = asStr(body.url).trim();
    if (connName) {
      const conn = cfg?.connections?.[connName];
      if (!conn) return Response.json({ error: `连接 ${connName} 未定义——先保存连接，或不带 connection 直接测临时 url/user/token` }, { status: 404 });
      options = conn.options;
      label = `connection=${connName}`;
    } else if (tempUrl) {
      options = { url: tempUrl, ...(asStr(body.credFile).trim() ? { credFile: asStr(body.credFile).trim() } : {}) };
      label = `url=${tempUrl}`;
    } else {
      return Response.json({ error: "带 connection 测已存连接，或带 url（可附 user/token）测保存前的临时配置" }, { status: 400 });
    }
    const r = await (d.testConnection ?? jenkinsTestConnection)({
      options,
      ...(tempUrl && !connName ? { url: tempUrl, user: asStr(body.user), token: asStr(body.token) } : {}),
    });
    // 审计零 token：只记目标与结果形态（url 不是机密；user/token 值绝不出现）
    auditHere("deploy.test-connection", label, `ok=${r.ok}${r.httpStatus !== undefined ? ` http=${r.httpStatus}` : ""} latency=${r.latencyMs}ms${r.jobCount !== undefined ? ` jobs=${r.jobCount}` : ""}${r.error ? ` error=${r.error}` : ""}`);
    return Response.json(r);
  },

  "GET /projects/:ws/publish": (req) => {
    const ws = routeParam(req, "ws");
    if (!ws) return Response.json({ error: "工作区名必填" }, { status: 400 });
    const pub = loadPublishBlock(ws);
    if (!pub) return Response.json({ error: `项目 ${ws} 没有发布配置（publish 块）` }, { status: 404 });
    return Response.json({ workspace: ws, publish: pub });
  },

  "GET /deploy/:ticketId": (req) => {
    const id = routeParam(req, "ticketId");
    if (!id) return Response.json({ error: "工单 id 必填" }, { status: 400 });
    const t = loadState().tickets[id];
    if (!t) return Response.json({ error: `未知工单 ${id}` }, { status: 404 });
    const cfg = (d.config ?? loadDeployConfig)();
    const events = (t.events ?? []).filter((e) => e.type === "deploy" || e.type === "deploy-done");
    const conns = cfg?.connections ?? {};
    const firstAdapter = Object.keys(conns).length ? asStr(conns[Object.keys(conns)[0]].adapter).trim() : "";
    return Response.json({
      ticketId: id,
      stage: t.stage,
      adapter: t.deploy?.adapter ?? (firstAdapter || null),
      deploy: t.deploy ?? null,
      running: isDeploying(id),
      events,
      // 事件史全量（含 stage）另给一份：看板详情里画完整时间线，不额外调 /activity
      timeline: t.events ?? [],
    });
  },
});

/** 在飞发布清单（诊断/管理面用；内核重启后为空——不持久化轮询，见 flow.ts 说明） */
export const deployingNow = deployingTickets;
