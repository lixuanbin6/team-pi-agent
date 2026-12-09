// meta.ts — P0-a 只读路由·元数据域（roles/models/providers/settings/schedule/mcp/skills/workspaces/apitest/wecom-channels/yunxiao 读/memory-config/knowledge/projects-scan）
// 纯移动自 kernel.ts routes 表；kernel 可变状态（currentWorkspace/云效草稿来源/memCfg）经 deps 注入，不 import kernel（防环）
import { readFileSync, existsSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve as pathResolve, sep } from "node:path";
import { homedir } from "node:os";
import { AGENT_DIR, WF_ROOT, MODELS_FILE, MEMORY_GLOBAL_FILE, workspaceConfigFile } from "../core/paths";
import { ROLES } from "../core/workflow";
import { loadSched } from "../core/scheduler";
import { listProviders } from "../core/provider-store";
import { loadSkillsList } from "../core/skills";
import { listWorkspaces } from "../core/workspace";
import { listMcp } from "../mcp-config";
import { pickerModels } from "../models";
import { loadStore, levelsFor } from "../models";
import { maskChannelForClient, type ChannelSecretFields } from "../wecom-secret";
import { readMemoryGlobal, readMemoryProject, memSearch, type MemCfg } from "../memory";
import { currentOperator, isLegacyOperator, authPathFor } from "../core/auth";
import { usageSummary } from "../core/operator-usage";
import type { RouteTable } from "./types";

export interface MetaDeps {
  currentWorkspace: () => string;        // kernel 持有的进程级单选（P0-c 收编 core/workspace 后换真源）
  workspaceFile: () => string;           // 当前工作区 workspace.json 路径
  memCfgCurrent: () => MemCfg | null;    // 记忆生效配置（项目开关 × 全局 mem0 地址）
  getYunxiaoDraftSrc: () => string;      // 云效写草稿来源会话（/ask 代签发后确认回对对话）
}

// CU-2 #2：频道配置读取改 channels[]（旧 wecomChannels 双读兼容），逐条脱敏下发（H8-a 沿用）
const listChannels = (d: MetaDeps): Response => {
  try {
    const ws = JSON.parse(readFileSync(workspaceConfigFile(d.currentWorkspace()), "utf8"));
    const list: (ChannelSecretFields & Record<string, unknown>)[] = Array.isArray(ws.channels) ? ws.channels : Array.isArray(ws.wecomChannels) ? ws.wecomChannels : [];
    return Response.json({ channels: list.map(maskChannelForClient) });
  } catch { return Response.json({ channels: [] }); }
};

export const metaRoutes = (d: MetaDeps): RouteTable => ({
    "GET /roles": () => Response.json(ROLES),
    "GET /models": () => {
      const store = loadStore(MODELS_FILE);
      return Response.json(Object.entries(store).filter(([n]) => n !== "schemaVersion").map(([provider, v]: any) => ({
        provider,
        // 非 chat 模型（embedding / rerank / 图像…）不进选择器：选中后一次对话就是一个 400。type 缺失算 chat（见 models.isChatModel）
        models: pickerModels(v.models ?? [], (id) => levelsFor(store, provider, id)),
      })));
    },
    "GET /providers": () => {
      // TEAM-DEPLOY A3：登录操作者只看到本人已配 key 的供应商（跨用户不可见）；legacy（单人模式）保持全量列表
      const op = currentOperator();
      const list = listProviders({ authPath: authPathFor(op) });
      return Response.json(isLegacyOperator(op) ? list : list.filter((p) => p.hasKey));
    },
    // 共享模型目录（不含任何 key 信息）：登录用户挑「要配 key 的供应商」用（本人列表只含已配的）
    "GET /providers/catalog": () => Response.json(listProviders().map((p) => ({ name: p.name, baseUrl: p.baseUrl, api: p.api, custom: p.custom, models: p.models }))),
    // A3：本人 usage 汇总（总量/按模型/近期明细；legacy = 单人模式聚合）
    "GET /providers/usage": () => Response.json({ operator: currentOperator(), ...usageSummary(currentOperator()) }),
    // pi 默认模型真源 = ~/.pi/agent/settings.json（Hermes config.yaml model.default 同形态）
    "GET /settings": () => {
      const s = existsSync(join(AGENT_DIR, "settings.json")) ? JSON.parse(readFileSync(join(AGENT_DIR, "settings.json"), "utf8")) : {};
      return Response.json({ defaultProvider: s.defaultProvider ?? "", defaultModel: s.defaultModel ?? "", defaultThinkingLevel: s.defaultThinkingLevel ?? "high" });
    },
    "GET /schedule": () => Response.json(loadSched()),
    "GET /mcp": () => Response.json(listMcp(d.workspaceFile()).map((x) => ({ ...x, envReady: !x.env || Boolean(process.env[x.env]) }))),
    "GET /skills": () => Response.json(loadSkillsList(d.currentWorkspace())),
    "GET /workspaces": () => Response.json({ current: d.currentWorkspace(), list: listWorkspaces() }),
    "GET /apitest": () => {
      const cfg0 = (() => { try { return JSON.parse(readFileSync(d.workspaceFile(), "utf8")); } catch { return {}; } })().apiTest ?? null;
      const ready = cfg0 ? Boolean(process.env[cfg0.userEnv ?? ""] && process.env[cfg0.passEnv ?? ""]) : false;
      return Response.json({ cfg: cfg0, credReady: ready });
    },
    "GET /channels": () => listChannels(d),
    "GET /wecom-channels": () => listChannels(d), // 兼容别名：dist 里旧面板/桌面壳仍打旧地址（CU-2 改名后的平滑过渡）
"GET /yunxiao/state": () => {
      const draft = process.env.YUNXIAO_WRITE_DRAFT ? JSON.parse(process.env.YUNXIAO_WRITE_DRAFT) : null;
      const until = Number(process.env.YUNXIAO_TOKEN_UNTIL ?? 0);
      return Response.json({ pending: !!draft, tool: draft?.tool ?? null, subject: draft?.args?.subject ?? null, until: until > Date.now() ? until : 0, src: draft ? d.getYunxiaoDraftSrc() : "" });
    },
"GET /yunxiao/draft": () => Response.json(process.env.YUNXIAO_WRITE_DRAFT ? JSON.parse(process.env.YUNXIAO_WRITE_DRAFT) : null),
    "GET /memory/config": async () => {
      const p = readMemoryProject(d.workspaceFile());
      const url = readMemoryGlobal(MEMORY_GLOBAL_FILE).url;
      const mc = d.memCfgCurrent();
      // F2-4：健康探测——复用 memSearch 通道（内置 3s 超时）ping 一条；server 停止时 UI 如实显示「不可达」
      let healthy = false;
      if (mc) { try { await memSearch(mc, "健康检查", 1); healthy = true; } catch { healthy = false; } }
      return Response.json({ url, enabled: p.enabled, scope: p.scope, resolvedScope: mc?.scope ?? "", active: Boolean(mc), healthy });
    },
"GET /knowledge/index": () => {
      const ws = d.currentWorkspace();
      const file = join(WF_ROOT, "projects", ws, "knowledge", "_index.md");
      if (!existsSync(file)) return Response.json({ scope: ws, raw: "" });
      // ponytail: 直接返回原文 + 前端按 ### / - 行渲染，不建结构化模型
      return Response.json({ scope: ws, raw: readFileSync(file, "utf8") });
    },

"GET /knowledge/files": (req) => {
      const dir = new URL(req.url).searchParams.get("dir") ?? "";
      const base = knowledgeRepoBase(d.currentWorkspace());
      const full = safeInsideBase(base, dir);
      // F1-3：前缀校验改为 realpath 后按路径分隔符比对，防 /repo-evil 与 symlink 逃逸
      if (!full) return Response.json({ error: "路径越界" }, { status: 400 });
      if (!existsSync(full)) return Response.json({ files: [] });
      const files = readdirSync(full, { withFileTypes: true }).filter((x) => x.isFile() && x.name.endsWith(".md")).map((x) => x.name);
      return Response.json({ dir, files });
    },
"GET /knowledge/file": (req) => {
      const p = new URL(req.url).searchParams.get("path") ?? "";
      const base = knowledgeRepoBase(d.currentWorkspace());
      const full = safeInsideBase(base, p);
      if (!full || !p.endsWith(".md")) return Response.json({ error: "路径越界" }, { status: 400 });
      try { return Response.json({ path: p, content: readFileSync(full, "utf8").slice(0, 50_000) }); }
      catch { return Response.json({ error: "文件不可读" }, { status: 404 }); }
    },
    "GET /projects/scan": (req) => {
      // ponytail: 浏览起点默认 <home>/workspace（无则 home），平台自适应（Windows 不存在该目录时回落 home）
      const home = homedir();
      const fallback = [join(home, "workspace"), home].find((x) => existsSync(x))!;
      const root = pathResolve(new URL(req.url).searchParams.get("root") || fallback);
      if (!existsSync(root)) return Response.json({ error: `目录不存在：${root}` }, { status: 400 });
      const parent = pathResolve(root, "..");
      let dirs: { name: string; git: boolean }[] = [];
      try { for (const f of readdirSync(root, { withFileTypes: true })) if (f.isDirectory() && !f.name.startsWith(".")) dirs.push({ name: f.name, git: existsSync(join(root, f.name, ".git")) }); } catch {}
      // ponytail: 截断 300 条；真要浏览巨型目录再说
      dirs.sort((a, b) => Number(b.git) - Number(a.git) || a.name.localeCompare(b.name));
      return Response.json({ root, parent, dirs: dirs.slice(0, 300) });
    },
});

// knowledgeRepoBase：项目 repo 根（配置 path 优先，回落 projects/<ws>/repo）——只被 knowledge 读路由用，随域搬来
const knowledgeRepoBase = (ws: string): string => {
  try {
    const cfg = JSON.parse(readFileSync(workspaceConfigFile(ws), "utf8"));
    if (cfg.path && existsSync(cfg.path)) return cfg.path;
  } catch {}
  return join(WF_ROOT, "projects", ws, "repo");
};

// F1-3：穿越/symlink 双防线（导出供单测）。先按分隔符前缀比对（拒绝 /repo-evil 这类同前缀兄弟目录），
// 再 realpathSync 解析真实路径复验（拒绝 base 内 symlink 指到 repo 外）。
// 目标不存在时 realpath 会 ENOENT——此时不可能有 symlink 组件，词法归序结果已足够，按字面路径放行交由上层 existsSync 处理。
export const safeInsideBase = (base: string, p: string): string | null => {
  const baseAbs = pathResolve(base);
  const full = pathResolve(baseAbs, p);
  if (full !== baseAbs && !full.startsWith(baseAbs + sep)) return null;
  try {
    const realBase = realpathSync(baseAbs);
    const real = realpathSync(full);
    if (real !== realBase && !real.startsWith(realBase + sep)) return null;
    return real;
  } catch {
    return full;
  }
};
