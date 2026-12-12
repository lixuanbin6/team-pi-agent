// plugins.ts — GOVERNANCE G7 路由域：插件安装/清单/授权/卸载/升级 + MCP 连接器表单面（增删改查/tools 探测）。
// 供应链闸门在 core/plugins（包名校验/--ignore-scripts/工具清单与敏感面预览/默认不授权）；
// 本文件做装配：workspace.json mcp[] 登记、受影响会话标脏、审计。wfRoot 由 deps 注入（单测可指向临时目录）。
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "../core/paths";
import {
  installPlugin, upgradePlugin, uninstallPlugin, loadManifest, saveManifest, authorizePlugin,
  effectiveRolesFor, checkPluginUpdates, getPluginLoadErrors, enablePlugin,
  upsertPluginConnectorInAllWorkspaces, removePluginConnectorInAllWorkspaces,
  DYN_DIR, MANIFEST_FILE,
} from "../core/plugins";
import { listMcp, upsertMcp, removeMcp, maskMcpForClient, resolvePath, type McpConnector } from "../mcp-config";
import { probeMcpTools } from "../core/mcp-probe";
import { auditHere, audit } from "../core/audit";
import { currentOperator } from "../core/auth";
import { routeParam } from "./types";
import type { RouteTable } from "./types";

export interface PluginsDeps {
  /** 受影响会话标脏（skipStreaming 语义）：授权/卸载/升级后按角色重建（安装时不标——工具还没授权） */
  disposeSessionsOfRoles: (roleNames: string[], opts?: { skipStreaming?: boolean }) => number;
  /** 当前工作区 workspace.json（MCP 连接器登记落点；缺省从 core/workspace 解析——测试注入临时文件） */
  workspaceFile?: () => string;
  /** 工作区根（scope=all / 卸载全扫 / 推广的扫描根；缺省 WF_ROOT——测试注入临时目录） */
  wfRoot?: () => string;
}

/** workspace.json 里登记/摘除动态插件（复用 mcp[] 加载链路：会话创建时 additionalExtensionPaths 自动带上）。单工作区落点。 */
function registerPluginConnector(wsFile: string, name: string, entryRel: string, enabled: boolean): void {
  const cfg = (() => { try { return JSON.parse(readFileSync(wsFile, "utf8")); } catch { return {} as Record<string, unknown>; } })();
  const list: McpConnector[] = Array.isArray(cfg.mcp) ? cfg.mcp : [];
  const connectorName = `plugin:${name}`;
  const path = `extensions-dynamic/${name}/${entryRel}`;
  const rest = list.filter((x) => x.name !== connectorName);
  if (enabled) rest.push({ name: connectorName, path, enabled: true });
  cfg.mcp = rest;
  const tmp = wsFile + ".tmp";
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n");
  renameSync(tmp, wsFile);
}

/** 按插件作用域登记：all → 全工作区 upsert（与卸载对称）；workspace → 仅当前工作区（返回改动文件数便于审计） */
function registerByScope(wfRoot: string, wsFile: string, name: string, entryRel: string, enabled: boolean, scope: "all" | "workspace" | undefined): number {
  if (scope === "workspace") { registerPluginConnector(wsFile, name, entryRel, enabled); return 1; }
  return upsertPluginConnectorInAllWorkspaces(wfRoot, name, entryRel, enabled);
}

/** PC-4（4.10）精选目录：内置验证过的候选清单（宁少勿错；包名均经 npm registry 核实存在且为 pi 扩展）。
 *  只读常量随 GET /plugins 下发，前端插件页「精选」区一键安装 + 确认卡按推荐授权预勾。建议清单，可调。 */
export interface CuratedPlugin { pkg: string; name: string; category: string; blurb: string; suggestRoles: string[] }
const CURATED_PLUGINS: readonly CuratedPlugin[] = [
  { pkg: "pi-web-search", name: "联网搜索", category: "联网", blurb: "给模型接入网页搜索工具，实时查证外部资料", suggestRoles: ["developer", "common-develop"] },
  { pkg: "billion-context", name: "上下文压缩", category: "上下文", blurb: "长会话自动压缩历史，省 token 不丢关键信息（无工具或按需授权）", suggestRoles: [] },
  { pkg: "pi-otel", name: "可观测追踪", category: "可观测", blurb: "OpenTelemetry 埋点追踪调用链路，看每次会话的耗时与工具足迹", suggestRoles: ["pi"] },
  { pkg: "pi-token-speed", name: "生成速度", category: "界面", blurb: "界面实时显示 token 生成速率（界面型，无工具，无需授权）", suggestRoles: [] },
  { pkg: "pi-background-tasks", name: "后台任务", category: "任务", blurb: "长耗时命令转后台执行，完成后回收结果（敏感面，授权后逐次确认）", suggestRoles: ["developer"] },
];

export const pluginsRoutes = (d: PluginsDeps): RouteTable => {
  const wsFile = defaultWsFile(d);
  const wfRoot = d.wfRoot ?? (() => WF_ROOT);
  const affectedRolesOf = (toolNames: string[]): string[] => effectiveRolesFor(toolNames);
  return {
    // G7 #2：安装（三通道）。响应=安装确认卡数据：声明的工具清单 + 敏感权限面 + 兼容结论 + 影响面提示。默认不授权任何角色。
    // PC-2 #3：scope 可选 "all"（默认，登记全部工作区，与卸载对称）| "workspace"（仅当前工作区）。
    "POST /plugins/install": async (req) => {
      try {
        const { source, name, scope } = await req.json();
        if (typeof source !== "string" || !source.trim()) return Response.json({ error: "source 必填（npm:pkg@ver | git:url | path:本地目录）" }, { status: 400 });
        if (scope !== undefined && scope !== "all" && scope !== "workspace") return Response.json({ error: "scope 只认 all（全部工作区，默认）| workspace（仅当前）" }, { status: 400 });
        const r = await installPlugin(source, { ...(name ? { name: String(name) } : {}), ...(scope ? { scope } : {}) });
        const registered = registerByScope(wfRoot(), wsFile(), r.name, r.entry, true, r.scope);
        const op = currentOperator();
        audit(op, "plugin.install", r.name, `${r.channel}:${r.source} → v${r.version ?? "-"}，声明工具 ${r.tools.length} 个，登记 ${registered} 个工作区（${r.scope === "workspace" ? "仅当前" : "全部"}）`);
        return Response.json({
          ok: true, plugin: { name: r.name, source: r.source, channel: r.channel, version: r.version, entry: r.entry, tools: r.tools, grantedRoles: [], enabled: true, scope: r.scope, compat: r.compat },
          sensitive: r.sensitive, sensitiveTools: r.sensitiveTools, scanned: r.scanned,
          note: `已安装并登记到${r.scope === "workspace" ? "当前工作区" : "全部工作区（可在插件行「推广到全部工作区」补登记新建工作区）"}（新会话生效）。工具默认不授权任何角色——POST /plugins/authorize 绑定后模型才可见；敏感面命中的工具授权后默认逐次确认。`,
        });
      } catch (e: any) { return Response.json({ error: e.message }, { status: /已存在|不合法|必填|无法识别|未找到|不存在/.test(e.message) ? 400 : 500 }); }
    },
    "GET /plugins": () => {
      const m = loadManifest();
      const loadErrors = getPluginLoadErrors(); // PC-2 #1：装配侧 resourceLoader 收集的加载错误（按插件名内存汇总）
      return Response.json({
        dynamicDir: DYN_DIR, manifestFile: MANIFEST_FILE, loadErrors,
        curated: CURATED_PLUGINS, // PC-4（4.10）：精选目录（建议清单，可调）
        plugins: m.plugins.map((p) => ({
          ...p,
          connector: `plugin:${p.name}`,
          entryAbs: resolvePath(WF_ROOT, `extensions-dynamic/${p.name}/${p.entry}`),
          effectiveRoles: effectiveRolesFor(p.tools), // roles.json 白名单实时扫描（真源），grantedRoles 是授权动作记录
          compat: p.compat ?? { status: "unverified" as const, detail: "尚未做过兼容比对（重新升级或检查更新后刷新）" },
          loadError: loadErrors[p.name],
        })),
      });
    },
    // G7 #4：授权绑定——manifest.grantedRoles 记录 + 工具名合入角色 tools 白名单（沿用 roles.json 现有机制）+ 标脏
    "POST /plugins/authorize": async (req) => {
      try {
        const { name, roles } = await req.json();
        if (!name || !Array.isArray(roles)) return Response.json({ error: "name 与 roles[] 必填" }, { status: 400 });
        const r = authorizePlugin(String(name), roles.map(String));
        if (r.merged.length) d.disposeSessionsOfRoles(r.merged, { skipStreaming: true });
        auditHere("plugin.authorize", String(name), `granted=[${r.entry.grantedRoles.join("、")}] 白名单变更角色=[${r.merged.join("、")}]`);
        return Response.json({ ok: true, plugin: r.entry, rebuilt: r.merged });
      } catch (e: any) { return Response.json({ error: e.message }, { status: /未知/.test(e.message) ? 404 : 400 }); }
    },
    // G7 #6：卸载（confirm 防误触）：动态区文件 + manifest + 全工作区 mcp[] 摘除 + 受影响会话标脏
    "POST /plugins/uninstall": async (req) => {
      try {
        const { name, confirm } = await req.json();
        if (!confirm) return Response.json({ error: "卸载需 confirm:true（动态区目录与授权记录一并移除，不影响内置区）" }, { status: 400 });
        const hit = uninstallPlugin(String(name));
        const ws = removePluginConnectorInAllWorkspaces(wfRoot(), hit.name);
        const affected = affectedRolesOf(hit.tools);
        const rebuilt = affected.length ? d.disposeSessionsOfRoles(affected, { skipStreaming: true }) : 0;
        auditHere("plugin.uninstall", hit.name, `来源 ${hit.channel}:${hit.source}；清理 ${ws} 个工作区登记；标脏角色=[${affected.join("、")}]`);
        return Response.json({ ok: true, removed: hit, cleanedWorkspaces: ws, rebuilt });
      } catch (e: any) { return Response.json({ error: e.message }, { status: /未知/.test(e.message) ? 404 : 400 }); }
    },
    // G7 #6：升级（npm→latest / git→重 clone / path→重拷贝）；清单版本/工具重扫 + 标脏。自动升不做，这里只人工触发
    "POST /plugins/upgrade": async (req) => {
      try {
        const { name } = await req.json();
        const r = await upgradePlugin(String(name));
        // entry 可能变：按记录的作用域刷新登记（旧条目按原 scope；未记录 scope 的旧数据按「全部」补齐，对齐默认语义）
        const registered = registerByScope(wfRoot(), wsFile(), r.name, r.entry, r.enabled, r.scope);
        const affected = affectedRolesOf(r.tools);
        const rebuilt = affected.length ? d.disposeSessionsOfRoles(affected, { skipStreaming: true }) : 0;
        auditHere("plugin.upgrade", r.name, `v${r.version ?? "-"}；声明工具 ${r.tools.length} 个；刷新 ${registered} 个工作区登记；标脏角色=[${affected.join("、")}]`);
        return Response.json({ ok: true, plugin: r, rebuilt });
      } catch (e: any) { return Response.json({ error: e.message }, { status: /未知/.test(e.message) ? 404 : 500 }); }
    },
    // PC-2 #3：已有条目「推广到全部工作区」——把当前（或任意一个工作区）登记复制到全部已有工作区，manifest.scope=all
    "POST /plugins/promote": async (req) => {
      try {
        const { name } = await req.json();
        const manifest = loadManifest();
        const hit = manifest.plugins.find((p) => p.name === String(name));
        if (!hit) return Response.json({ error: `未知插件 ${name}` }, { status: 404 });
        const updated = upsertPluginConnectorInAllWorkspaces(wfRoot(), hit.name, hit.entry, hit.enabled);
        hit.scope = "all";
        saveManifest(manifest);
        auditHere("plugin.promote", hit.name, `推广到全部工作区：更新 ${updated} 个 workspace.json（enabled=${hit.enabled}）`);
        return Response.json({ ok: true, name: hit.name, scope: "all", updated });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    // PC-2 #1 恢复入口：连败自动停用后重新启用——manifest.enabled 翻回 true + 按 scope 记录同步翻回工作区连接器
    "POST /plugins/enable": async (req) => {
      try {
        const { name } = await req.json();
        const r = enablePlugin(String(name), { wfRoot: wfRoot(), wsFile: wsFile() });
        auditHere("plugin.enable", r.entry.name, `重新启用：刷新 ${r.registered} 个工作区登记（${r.entry.scope === "workspace" ? "仅当前" : "全部"}）；若根因未修仍会再次自动停用`);
        return Response.json({ ok: true, plugin: r.entry, registered: r.registered });
      } catch (e: any) { return Response.json({ error: e.message }, { status: /未知/.test(e.message) ? 404 : 400 }); }
    },
    // G7 #5：升级检测（手动触发面；每周自动巡检在 kernel 启动器）。只查不升，结果经 SSE notice + 本响应双通道
    "POST /plugins/check-updates": async () => {
      const updates = await checkPluginUpdates();
      const available = updates.filter((u) => u.updateAvailable);
      if (available.length) {
        const { emit } = await import("../core/bus");
        emit({ type: "notice", message: `插件升级可用：${available.map((u) => `${u.name} ${u.installed ?? "-"} → ${u.latest}`).join("、")}（只提醒不自动升，POST /plugins/upgrade 人工确认）`, plugins: available });
      }
      return Response.json({ checkedAt: new Date().toISOString(), updates });
    },

    // ---------- G7 #3：MCP 安装 UI 化后端（表单增删改查，终结手编 workspace.json） ----------
    "POST /mcp/servers": async (req) => {
      try {
        const input = await req.json();
        const c = upsertMcp(wsFile(), input);
        auditHere("mcp.upsert", String(input?.name ?? ""), `path=${c.path || "-"} testUrl=${c.testUrl || "-"} enabled=${c.enabled}`);
        return Response.json({ ok: true, connector: maskMcpForClient(c) });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "DELETE /mcp/servers": async (req) => {
      try {
        const { name } = await req.json();
        const hit = removeMcp(wsFile(), String(name));
        auditHere("mcp.remove", String(name), `path=${hit.path || "-"} testUrl=${hit.testUrl || "-"}`);
        return Response.json({ ok: true, removed: { name: hit.name } });
      } catch (e: any) { return Response.json({ error: e.message }, { status: /未知/.test(e.message) ? 404 : 400 }); }
    },
    // 表单列表（含 env 脱敏）；复用既有 GET /mcp 的话 envReady 语义在 admin 域——这里给表单页全量脱敏面
    "GET /mcp/servers": () => {
      try { return Response.json({ servers: listMcp(wsFile()).map(maskMcpForClient) }); }
      catch { return Response.json({ servers: [] }); }
    },
  };
};

/** workspace.json 解析（deps 注入优先；缺省当前工作区） */
export const defaultWsFile = (d: PluginsDeps): (() => string) => {
  if (d.workspaceFile) return d.workspaceFile;
  const { workspaceFile } = require("../core/workspace") as typeof import("../core/workspace");
  return workspaceFile;
};

/** 动态参数路由 handler（kernel 从 GET /mcp/servers/:name/tools 解析出 name 后调用） */
export const mcpServerToolsRoute = (d: PluginsDeps) => async (req: Request): Promise<Response> => {
  const name = routeParam(req, "name");
  if (!name) return Response.json({ error: "name 必填" }, { status: 400 });
  const connector = listMcp(defaultWsFile(d)()).find((x) => x.name === name);
  if (!connector) return Response.json({ error: `未知 MCP ${name}` }, { status: 404 });
  const r = await probeMcpTools(WF_ROOT, connector);
  return Response.json({ name, ...r });
};
