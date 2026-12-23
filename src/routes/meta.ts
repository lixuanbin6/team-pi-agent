// meta.ts — P0-a 只读路由·元数据域（roles/models/providers/settings/schedule/mcp/skills/workspaces/apitest/wecom-channels/memory-config/knowledge/projects-scan）
// 纯移动自 kernel.ts routes 表；kernel 可变状态（currentWorkspace/memCfg）经 deps 注入，不 import kernel（防环）
// 阶段三·任务 4：旧读草稿接口 /yunxiao/state、/yunxiao/draft 已删（旧写窗口作废，唯一写路径 = 批准清单执行器）
import { readFileSync, existsSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve as pathResolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { AGENT_DIR, WF_ROOT, MODELS_FILE, MEMORY_GLOBAL_FILE, workspaceConfigFile } from "../core/paths";
import { ROLES } from "../core/workflow";
import { loadSched, nextCronRun, readExecRecords } from "../core/scheduler";
import { listProviders } from "../core/provider-store";
import { PROVIDER_PRESETS } from "../core/provider-presets";
import { loadSkillsList } from "../core/skills";
import { listWorkspaces } from "../core/workspace";
import { listRegistered } from "../core/projects-registry";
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
    // F3：厂商预设目录（仓库内置，不含 key）——新建供应商表单下拉自动填 baseUrl/api/常用模型
    "GET /providers/presets": () => Response.json(PROVIDER_PRESETS),
    // A3：本人 usage 汇总（总量/按模型/近期明细；legacy = 单人模式聚合）
    "GET /providers/usage": () => Response.json({ operator: currentOperator(), ...usageSummary(currentOperator()) }),
    // pi 默认模型真源 = ~/.pi/agent/settings.json（Hermes config.yaml model.default 同形态）
    "GET /settings": () => {
      const s = existsSync(join(AGENT_DIR, "settings.json")) ? JSON.parse(readFileSync(join(AGENT_DIR, "settings.json"), "utf8")) : {};
      return Response.json({ defaultProvider: s.defaultProvider ?? "", defaultModel: s.defaultModel ?? "", defaultThinkingLevel: s.defaultThinkingLevel ?? "high" });
    },
    // F3（任务 2.1）：列表回传 nextRunAt（启用的 cron 任务下次触发 ISO 时间；禁用/once/非法 cron → null）。字段纯增量，旧前端不读不影响。
    "GET /schedule": () => {
      const now = new Date();
      const tasks = loadSched();
      return Response.json(Object.fromEntries(Object.entries(tasks).map(([name, t]) => {
        const next = t.enabled && !t.once ? nextCronRun(t.cron, now) : null;
        return [name, { ...t, nextRunAt: next ? next.toISOString() : null }];
      })));
    },
    // F3：ExecutionRecord 读取（最近 N 条，新→旧）——页面「最近执行」展开；limit 夹在 1–100
    "GET /schedule/history": (req) => {
      const limit = Number(new URL(req.url).searchParams.get("limit") ?? 20);
      return Response.json(readExecRecords(Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 100) : 20));
    },
    "GET /mcp": () => Response.json(listMcp(d.workspaceFile()).map((x) => ({ ...x, envReady: !x.env || Boolean(process.env[x.env]) }))),
    "GET /skills": () => Response.json(loadSkillsList(d.currentWorkspace())),
    "GET /workspaces": () => {
      const dirList = listWorkspaces();
      // D-2 边界：本机模式项目（projects-registry）并入列表——它们的数据在成员本机（无云端目录），
      // 不合并则看板「看不到项目」。runnerMode 标记供前端区分展示。
      const registered = listRegistered();
      const regByName = new Map(registered.map((r) => [r.name, r]));
      // W v2：注册表项目统一带团队元数据（repo/基线）——无论有无云端目录（fetchProjectMeta 数据源）
      const withMeta = dirList.map((w) => {
        const r = regByName.get(w.name);
        if (!r) return w;
        regByName.delete(w.name);
        return { ...w, runnerMode: true, runnerOnline: r.runnerOnline, ...(r.repo ? { repo: r.repo } : {}), ...(r.worktreeBaseBranch ? { worktreeBaseBranch: r.worktreeBaseBranch } : {}), ...(r.localPath ? { localPath: r.localPath } : {}) };
      });
      const localOnes = [...regByName.values()].map((r) => ({
        name: r.name, kind: "project" as const, runnerMode: true, runnerOnline: r.runnerOnline,
        ...(r.repo ? { repo: r.repo } : {}),
        ...(r.worktreeBaseBranch ? { worktreeBaseBranch: r.worktreeBaseBranch } : {}),
        ...(r.localPath ? { localPath: r.localPath } : {}),
      }));
      return Response.json({ current: d.currentWorkspace(), list: [...withMeta, ...localOnes] });
    },
    "GET /apitest": () => {
      const cfg0 = (() => { try { return JSON.parse(readFileSync(d.workspaceFile(), "utf8")); } catch { return {}; } })().apiTest ?? null;
      const ready = cfg0 ? Boolean(process.env[cfg0.userEnv ?? ""] && process.env[cfg0.passEnv ?? ""]) : false;
      return Response.json({ cfg: cfg0, credReady: ready });
    },
    "GET /channels": () => listChannels(d),
    "GET /wecom-channels": () => listChannels(d), // 兼容别名：dist 里旧面板/桌面壳仍打旧地址（CU-2 改名后的平滑过渡）
    "GET /memory/config": async () => {
      const p = readMemoryProject(d.workspaceFile());
      const url = readMemoryGlobal(MEMORY_GLOBAL_FILE).url;
      const mc = d.memCfgCurrent();
      // F2-4：健康探测——复用 memSearch 通道（内置 3s 超时）ping 一条；server 停止时 UI 如实显示「不可达」
      let healthy = false;
      // §1 重要性评分：探测不算召回（record=false），防 UI 反复开面板把权重灌给「健康检查」碰巧命中的那条记忆
      if (mc) { try { await memSearch(mc, "健康检查", 1, { record: false }); healthy = true; } catch { healthy = false; } }
      return Response.json({ url, enabled: p.enabled, scope: p.scope, resolvedScope: mc?.scope ?? "", active: Boolean(mc), healthy });
    },
"GET /knowledge/index": () => {
      const ws = d.currentWorkspace();
      const file = knowledgeIndexFile(ws);
      // F3：索引路径同样过 safeInsideBase 双防线（工作区名虽来自内核状态，新增读写接口一律走这层防护）
      if (!file) return Response.json({ error: "路径越界" }, { status: 400 });
      // ponytail: 直接返回原文 + 前端按 ### / - 行渲染，不建结构化模型
      // F3：hash=内容版本指纹，编辑器打开时记下、保存时比对 → 冲突检测（绝不静默覆盖）
      const raw = existsSync(file) ? readFileSync(file, "utf8") : "";
      return Response.json({ scope: ws, raw, hash: contentHash(raw) });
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
      try {
        const text = readFileSync(full, "utf8");
        const LIMIT = 50_000; // 沿用旧截断上限；F3：附 total/truncated，前端给「已截断，共 N 字」提示
        return Response.json({ path: p, content: text.slice(0, LIMIT), total: text.length, truncated: text.length > LIMIT });
      }
      catch { return Response.json({ error: "文件不可读" }, { status: 404 }); }
    },
    // F3：docs/INDEX.md 规范联动——扫仓库 docs/ 的 markdown 列候选（显式触发不自动；排除 archive/）。
    // exists=该路径已在 _index.md 出现（前端默认不勾选并标注「已收录」）
    "GET /knowledge/docs-scan": () => {
      const ws = d.currentWorkspace();
      const docs = scanDocsMd(knowledgeRepoBase(ws));
      const idxFile = knowledgeIndexFile(ws);
      const raw = idxFile && existsSync(idxFile) ? readFileSync(idxFile, "utf8") : "";
      return Response.json({ scope: ws, docs: docs.map((x) => ({ ...x, exists: raw.includes(x.path) })) });
    },
    "GET /projects/scan": (req) => {
      // ponytail: 浏览起点默认 <home>/workspace（无则 home），平台自适应（Windows 不存在该目录时回落 home）
      const home = homedir();
      const fallback = [join(home, "workspace"), home].find((x) => existsSync(x))!;
      const root = pathResolve(new URL(req.url).searchParams.get("root") || fallback);
      if (!existsSync(root)) return Response.json({ error: `目录不存在：${root}` }, { status: 400 });
      const parent = pathResolve(root, "..");
      const dirs: { name: string; git: boolean }[] = [];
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

// ---------- F3 知识库增强（导出供单测与 admin 写路由复用） ----------

// _index.md 路径解析：经 safeInsideBase 双防线校验。工作区名虽来自内核状态，写接口一律过这层（纵深防御）
export const knowledgeIndexFile = (ws: string): string | null =>
  safeInsideBase(join(WF_ROOT, "projects"), join(ws, "knowledge", "_index.md"));

// 内容版本指纹：编辑器打开时记下、保存时与磁盘现值比对，不一致即冲突（409），绝不静默覆盖
export const contentHash = (s: string): string => createHash("sha256").update(s).digest("hex");

// 冲突差异概要：按行多重集粗算 +新增/-删除 行数（不做逐字 diff，给人看量级）
export const diffSummary = (oldText: string, newText: string): { added: number; removed: number } => {
  const count = (s: string) => { const m = new Map<string, number>(); for (const l of s.split("\n")) m.set(l, (m.get(l) ?? 0) + 1); return m; };
  const a = count(oldText), b = count(newText);
  let added = 0, removed = 0;
  for (const [l, n] of b) { const d = n - (a.get(l) ?? 0); if (d > 0) added += d; }
  for (const [l, n] of a) { const d = n - (b.get(l) ?? 0); if (d > 0) removed += d; }
  return { added, removed };
};

// docs/ 扫描（docs/INDEX.md 规范联动）：递归收 markdown（排除 archive/ 与隐藏文件，上限 200 个）。
// 标题=首个标题行；摘要=首个非标题段落一行（剥列表/引用标记，截 80 字）
export const scanDocsMd = (repoBase: string, max = 200): { title: string; path: string; summary: string }[] => {
  const docsRoot = join(repoBase, "docs");
  if (!existsSync(docsRoot)) return [];
  const out: { title: string; path: string; summary: string }[] = [];
  const walk = (dir: string, rel: string, depth: number) => {
    if (out.length >= max || depth > 6) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      if (e.isDirectory()) { if (e.name !== "archive") walk(join(dir, e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1); continue; }
      if (!e.isFile() || !e.name.endsWith(".md")) continue;
      const parsed = parseDocMd(join(dir, e.name), `docs/${rel ? `${rel}/` : ""}${e.name}`);
      if (parsed) out.push(parsed);
      if (out.length >= max) return;
    }
  };
  walk(docsRoot, "", 0);
  out.sort((x, y) => x.path.localeCompare(y.path));
  return out;
};

const parseDocMd = (file: string, rel: string): { title: string; path: string; summary: string } | null => {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return null; }
  if (text.length > 64_000) text = text.slice(0, 64_000); // 只取标题+摘要，不必全读
  const lines = text.split("\n");
  let start = 0;
  if (lines[0]?.trim() === "---") { // YAML frontmatter：跳过到闭合 ---（未闭合则全文不取）
    start = lines.length;
    for (let i = 1; i < lines.length; i++) if (/^---\s*$/.test(lines[i].trim())) { start = i + 1; break; }
  }
  let title = "", summary = "", fence = false;
  for (let i = start; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith("```")) { fence = !fence; continue; }
    if (fence || !t || t === "---") continue;
    const h = /^#{1,6}\s+(.*)$/.exec(t);
    if (h) { if (!title) title = h[1].replace(/#+\s*$/, "").trim(); continue; }
    if (!summary) summary = t.replace(/^[>\-*+]\s+/, "").replace(/^\d+[.)]\s+/, "").replace(/`/g, "").replace(/\s+/g, " ").trim();
  }
  if (summary.length > 80) summary = `${summary.slice(0, 79)}…`;
  return { title: title || rel.replace(/\.md$/, "").split("/").pop() || rel, path: rel, summary };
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
