// deploy.ts — G-1 部署编排只读路由（发布触发不新增 API：复用 POST /advance 的 confirm 闸门流）
//   GET /deploy/config      看板/设置面读「发布是否启用 + 可选环境」（deployed 确认弹窗据此决定是否弹环境选择）
//   GET /deploy/:ticketId   单票最近一次发布状态 + 发布事件史（看板徽标点开详情；内核重启后也是这一份真相）
// 两条都是只读：不改状态、不触发发布（触发只有 advance(confirm:true) 一个人口，人拍板不可绕过）。
import { loadState } from "../core/tickets";
import { deployEnvironments, loadDeployConfig, type DeployConfig } from "../core/deploy/config";
import { deployingTickets, isDeploying } from "../core/deploy/flow";
import { listDeployAdapters } from "../core/deploy/adapter";
import { routeParam, type RouteTable } from "./types";

export interface DeployRouteDeps {
  /** 发布配置读取（缺省 loadDeployConfig；单测注入替身，不依赖真实 deploy.json） */
  config?: () => DeployConfig | null;
}

export const deployRoutes = (d: DeployRouteDeps = {}): RouteTable => ({
  // 未配置 adapter → enabled:false（看板不弹环境选择、不发任何请求）
  "GET /deploy/config": () => {
    const cfg = (d.config ?? loadDeployConfig)();
    const adapter = String(cfg?.adapter ?? "").trim();
    return Response.json({
      enabled: Boolean(adapter),
      adapter: adapter || null,
      // 适配器是否已注册（配置写了但实现没装/拼错时，看板可提示而不是静默「发布中」永远不动）
      registered: adapter ? listDeployAdapters().includes(adapter) : false,
      environments: deployEnvironments(cfg),
    });
  },
  "GET /deploy/:ticketId": (req) => {
    const id = routeParam(req, "ticketId");
    if (!id) return Response.json({ error: "工单 id 必填" }, { status: 400 });
    const t = loadState().tickets[id];
    if (!t) return Response.json({ error: `未知工单 ${id}` }, { status: 404 });
    const cfg = (d.config ?? loadDeployConfig)();
    const events = (t.events ?? []).filter((e) => e.type === "deploy" || e.type === "deploy-done");
    return Response.json({
      ticketId: id,
      stage: t.stage,
      adapter: t.deploy?.adapter ?? (String(cfg?.adapter ?? "").trim() || null),
      deploy: t.deploy ?? null,
      running: isDeploying(id),
      events,
      // 事件史全量（含 stage）另给一份：看板详情里画完整时间线，不额外调 /activity
      timeline: t.events ?? [],
    });
  },
});

/** 在飞发布清单（诊断/管理面用；内核重启后为空——v1 不持久化轮询，见 flow.ts 说明） */
export const deployingNow = deployingTickets;
