// plugins.ts — GOVERNANCE G7 路由域：插件安装/清单/授权/卸载/升级 + MCP 连接器表单面（增删改查/tools 探测）。
// 供应链闸门在 core/plugins（包名校验/--ignore-scripts/工具清单与敏感面预览/默认不授权）；
// 本文件做装配：workspace.json mcp[] 登记、受影响会话标脏、审计。wfRoot 由 deps 注入（单测可指向临时目录）。
import { readFileSync, existsSync, writeFileSync, renameSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "../core/paths";
import {
  installPlugin, upgradePlugin, uninstallPlugin, loadManifest, authorizePlugin,
  effectiveRolesFor, checkPluginUpdates, DYN_DIR, MANIFEST_FILE,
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
}

/** workspace.json 里登记/摘除动态插件（复用 mcp[] 加载链路：会话创建时 additionalExtensionPaths 自动带上） */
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

/** 摘除所有工作区里的该插件连接器（安装登记在当前工作区，卸载全扫——防跨工作区残留） */
function unregisterPluginEverywhere(wfRoot: string, name: string): number {
  let n = 0;
  const roots = [join(wfRoot, "projects"), join(wfRoot, "agents")];
  for (const root of roots) {
    let dirs: string[] = [];
    try { dirs = readdirSync(root) as string[]; } catch { continue; }
    for (const d of dirs) {
      const f = join(root, d, "workspace.json");
      if (!existsSync(f)) continue;
      try {
        const cfg = JSON.parse(readFileSync(f, "utf8"));
        if (!Array.isArray(cfg.mcp)) continue;
        const next = cfg.mcp.filter((x: McpConnector) => x.name !== `plugin:${name}`);
        if (next.length !== cfg.mcp.length) { cfg.mcp = next; writeFileSync(f, JSON.stringify(cfg, null, 2) + "\n"); n++; }
      } catch { /* 坏配置跳过 */ }
    }
  }
  return n;
}

export const pluginsRoutes = (d: PluginsDeps): RouteTable => {
  const wsFile = defaultWsFile(d);
  const affectedRolesOf = (toolNames: string[]): string[] => effectiveRolesFor(toolNames);
  return {
    // G7 #2：安装（三通道）。响应=安装确认卡数据：声明的工具清单 + 敏感权限面 + 影响面提示。默认不授权任何角色。
    "POST /plugins/install": async (req) => {
      try {
        const { source, name } = await req.json();
        if (typeof source !== "string" || !source.trim()) return Response.json({ error: "source 必填（npm:pkg@ver | git:url | path:本地目录）" }, { status: 400 });
        const r = await installPlugin(source, { ...(name ? { name: String(name) } : {}) });
        registerPluginConnector(wsFile(), r.name, r.entry, true);
        const op = currentOperator();
        audit(op, "plugin.install", r.name, `${r.channel}:${r.source} → v${r.version ?? "-"}，声明工具 ${r.tools.length} 个`);
        return Response.json({
          ok: true, plugin: { name: r.name, source: r.source, channel: r.channel, version: r.version, entry: r.entry, tools: r.tools, grantedRoles: [], enabled: true },
          sensitive: r.sensitive, scanned: r.scanned,
          note: "已安装并登记到当前工作区（新会话生效）。工具默认不授权任何角色——POST /plugins/authorize 绑定后模型才可见；已活跃会话标脏后重建。",
        });
      } catch (e: any) { return Response.json({ error: e.message }, { status: /已存在|不合法|必填|无法识别|未找到|不存在/.test(e.message) ? 400 : 500 }); }
    },
    "GET /plugins": () => {
      const m = loadManifest();
      return Response.json({
        dynamicDir: DYN_DIR, manifestFile: MANIFEST_FILE,
        plugins: m.plugins.map((p) => ({
          ...p,
          connector: `plugin:${p.name}`,
          entryAbs: resolvePath(WF_ROOT, `extensions-dynamic/${p.name}/${p.entry}`),
          effectiveRoles: effectiveRolesFor(p.tools), // roles.json 白名单实时扫描（真源），grantedRoles 是授权动作记录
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
        const ws = unregisterPluginEverywhere(WF_ROOT, hit.name);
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
        registerPluginConnector(wsFile(), r.name, r.entry, r.enabled); // entry 可能变：刷新登记
        const affected = affectedRolesOf(r.tools);
        const rebuilt = affected.length ? d.disposeSessionsOfRoles(affected, { skipStreaming: true }) : 0;
        auditHere("plugin.upgrade", r.name, `v${r.version ?? "-"}；声明工具 ${r.tools.length} 个；标脏角色=[${affected.join("、")}]`);
        return Response.json({ ok: true, plugin: r, rebuilt });
      } catch (e: any) { return Response.json({ error: e.message }, { status: /未知/.test(e.message) ? 404 : 500 }); }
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
