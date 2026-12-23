// admin.ts — P0-b 写路由·管理配置域（roles/apitest/projects/schedule/mcp/skills/settings/providers/memory/workspaces-select）
// 纯移动自 kernel.ts routes 表；kernel 状态（currentWorkspace 单例/reloadSessions/testMcp/记忆配置）经 deps 注入
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, rmSync, renameSync, realpathSync, cpSync, lstatSync, statSync, type Stats } from "node:fs";
import { join, resolve as pathResolve, dirname, basename, sep } from "node:path";
import { WF_ROOT, AGENT_DIR, MODELS_FILE, WS_CURRENT_FILE, MEMORY_GLOBAL_FILE } from "../core/paths";
import { ROLES } from "../core/workflow";
import { loadSched, saveSched, validateCron, mergeSchedPatch } from "../core/scheduler";
import { listProviders, saveProviderKey, writeCustomProviderConfig, discoverProviderModels, providerUsages, deleteProvider, pruneUnconfiguredProviders, sampleProviderModels, saveProviderTestResult, type ProviderTestResult } from "../core/provider-store";
import { loadSkillsList, readWorkspaceSkills, writeWorkspaceSkills, skillRootEntries, invalidateSkillParseCache, skillsTrashRoot, type SkillRootEntry } from "../core/skills";
import { listWorkspaces } from "../core/workspace";
import { listMcp, toggleMcp, type McpConnector } from "../mcp-config";
import type { ProviderApi } from "../provider-models";
import { loadStore } from "../models";
import { toStoredModels, normalizeContext } from "../provider-models";
import { writeMemoryGlobal, writeMemoryProject, memList, memAdd, memDelete, memSearch, memoryKindOf, sanitizeMemError, type MemCfg } from "../memory";
import { currentOperator, authPathFor } from "../core/auth";
import { maskWebhook, readNotifyConfig, resolveWecomWebhook, sendWecomText, loadNotifyTargets, saveNotifyTargets } from "../core/notify";
import { randomUUID } from "node:crypto";
import { auditHere } from "../core/audit";
import { getApproveAllowlist, setApproveAllowlist } from "../core/decision-accounts";
import { emit } from "../core/bus";
import { registerProject } from "../core/projects-registry";
import { enqueueForRunner, listRunners } from "../core/runner-hub";
// 本机模式目录浏览：经 runner 的 ls（只读不弹确认卡）中转——浏览器安全模型禁止网页直读客户端 FS，
// 「选本机已有项目」的唯一正解是让看板经中心下发 ls 到成员代理，列表回染成可点选路径。
import { homedir } from "node:os";
import { knowledgeIndexFile, contentHash, diffSummary, safeInsideBase } from "./meta";
import type { RouteTable } from "./types";

export interface AdminDeps {
  currentWorkspace: () => string;
  setCurrentWorkspace: (name: string) => void;
  workspaceFile: () => string;
  reloadSessions: () => number;
  testMcp: (connector: McpConnector) => Promise<{ ok: boolean; message: string }>;
  refreshProviderModelsAndReload: (name: string) => Promise<{ endpoint: string; models: string[] }>;
  runTask: (name: string) => Promise<unknown>;
  memCfgCurrent: () => MemCfg | null;
  disposeSessionsOfRole: (roleName: string, opts?: { skipStreaming?: boolean }) => number; // markAgentDirty（v11 M2）
  disposeSessionsOfRoles: (roleNames: string[], opts?: { skipStreaming?: boolean }) => number; // F2-2 技能 toggle 收敛影响面
}

export const adminRoutes = (d: AdminDeps): RouteTable => ({
    // ponytail: 角色可配置（参照 Wa-PiAgent）——保存即热生效（ROLES 对象原位替换），roles.json 落盘
    "POST /roles/save": async (req) => {
      const { name, role } = await req.json();
      if (!name || !role?.displayName || !Array.isArray(role.tools) || !role.systemPrompt || !role.model) {
        return Response.json({ error: "name、displayName、tools、systemPrompt、model 必填" }, { status: 400 });
      }
      const p = join(WF_ROOT, "roles.json");
      const all = JSON.parse(readFileSync(p, "utf8"));
      const store = all.roles ?? all;
      // 字段保全：保存接口按固定清单重建角色，未列出的字段会被静默丢弃。已知两次踩坑——
      //   skills（B3 技能白名单）：在设置页保存任意角色即丢失；
      //   dbx（只读防线）：丢失后 riskbot 退回「名为只读、实为可写生产库」。
      // 规则：dbx 属安全边界，不采信前端提交值，只沿用磁盘上已有的；skills 正常透传。
      const prev = store[name] ?? {};
      const dbxFromDisk = (prev.dbx && typeof prev.dbx === "object") ? prev.dbx : undefined;
      // G1：dbx 豁免注释（pi 角色「维护者职责豁免」）同为磁盘保全字段，前端不提交，丢了就无法解释豁免原因
      const dbxExemptNoteFromDisk = typeof prev.dbxExemptNote === "string" ? prev.dbxExemptNote : undefined;
      store[name] = {
        displayName: role.displayName,
        ...(role.description ? { description: role.description } : {}),
        tools: role.tools,
        cwd: role.cwd ?? "$repo",
        readOnly: Boolean(role.readOnly),
        model: role.model,
        systemPrompt: role.systemPrompt,
        ...(role.bashDenylist?.length ? { bashDenylist: role.bashDenylist } : {}),
        ...(role.general !== undefined ? { general: Boolean(role.general) } : {}),
        ...(Array.isArray(role.skills) && role.skills.length ? { skills: role.skills } : {}),
        ...(dbxFromDisk ? { dbx: dbxFromDisk } : {}),
        ...(dbxExemptNoteFromDisk ? { dbxExemptNote: dbxExemptNoteFromDisk } : {}),
      };
      writeFileSync(p, `${JSON.stringify(all, null, 1)}\n`);
      for (const k of Object.keys(ROLES)) if (!store[k]) delete ROLES[k];
      Object.assign(ROLES, store);
      // markAgentDirty：旧会话仍握旧 systemPrompt/工具，按角色重建。
      // 正在流式的会话不中止（会打断该角色其他工单正在跑的回合），标脏、空闲后复用时重建。
      const n = d.disposeSessionsOfRole(name, { skipStreaming: true });
      return Response.json({ ok: true, roles: Object.keys(ROLES), rebuilt: n });
    },
    "POST /roles/delete": async (req) => {
      const { name } = await req.json();
      const p = join(WF_ROOT, "roles.json");
      const all = JSON.parse(readFileSync(p, "utf8"));
      const store = all.roles ?? all;
      if (!store[name]) return Response.json({ error: `角色 ${name} 不存在` }, { status: 404 });
      delete store[name]; delete ROLES[name];
      writeFileSync(p, `${JSON.stringify(all, null, 1)}\n`);
      d.disposeSessionsOfRole(name); // 被删角色的会话一并回收
      return Response.json({ ok: true });
    },
    "POST /apitest": async (req) => {
      try {
        const { cfg: cfg0 } = await req.json();
        if (!cfg0?.baseUrl || !cfg0.loginPath) return Response.json({ error: "baseUrl 和 loginPath 必填" }, { status: 400 });
        const wFile = d.workspaceFile();
        const wsCfg = (() => { try { return JSON.parse(readFileSync(wFile, "utf8")); } catch { return {}; } })();
        wsCfg.apiTest = { ...wsCfg.apiTest, ...cfg0 };
        // 启用 api-test 连接器（没配过就补一条）
        if (!wsCfg.mcp?.some((x: McpConnector) => x.name === "api-test")) {
          wsCfg.mcp = [...(wsCfg.mcp ?? []), { name: "api-test", path: "_shared/extensions/api-test-mcp.ts", enabled: true }];
        } else {
          wsCfg.mcp = wsCfg.mcp.map((x: McpConnector) => x.name === "api-test" ? { ...x, enabled: true } : x);
        }
        writeFileSync(wFile, `${JSON.stringify(wsCfg, null, 2)}\n`);
        return Response.json({ ok: true, cfg: wsCfg.apiTest });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
"POST /apitest/test": async () => {
      const steps: { step: string; ok: boolean; message: string }[] = [];
      const wsCfg = (() => { try { return JSON.parse(readFileSync(d.workspaceFile(), "utf8")); } catch { return {}; } })();
      const c = wsCfg.apiTest;
      steps.push({ step: "配置", ok: Boolean(c?.baseUrl && c?.loginPath), message: c ? `${c.baseUrl}${c.loginPath}` : "workspace.json 无 apiTest 节" });
      if (!c) return Response.json({ ok: false, steps });
      const user = process.env[c.userEnv ?? ""], pass = process.env[c.passEnv ?? ""];
      steps.push({ step: "凭据", ok: Boolean(user && pass), message: user && pass ? `${c.userEnv}/${c.passEnv} 就绪` : `.env 缺 ${c.userEnv ?? "?"}/${c.passEnv ?? "?"}` });
      if (!user || !pass) return Response.json({ ok: false, steps });
      try {
        const r = await fetch(c.baseUrl + c.loginPath, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ [c.userKey ?? "username"]: user, [c.passKey ?? "password"]: pass, ...(c.extraBody ? JSON.parse(c.extraBody) : {}) }), signal: AbortSignal.timeout(20000) });
        const body = await r.json().catch(() => ({}));
        const dig = (o: unknown, path: string) => path.split(".").reduce<unknown>((x, k) => (x && typeof x === "object" ? (x as any)[k] : undefined), o);
        const tok = dig(body, c.tokenField ?? "data.token");
        steps.push({ step: "登录", ok: r.ok && Boolean(tok), message: r.ok ? (tok ? `HTTP ${r.status}，token 已取到` : `HTTP ${r.status}，但 ${c.tokenField ?? "data.token"} 没取到`) : `HTTP ${r.status}` });
        if (r.ok && tok && c.probePath) {
          const dig = (o: unknown, path: string) => path.split(".").reduce<unknown>((x, k) => (x && typeof x === "object" ? (x as any)[k] : undefined), o);
          const uid = String(dig(body, "content.userId") ?? dig(body, "data.userId") ?? "");
          const mid = String(dig(body, "content.merchantId") ?? dig(body, "data.merchantId") ?? "");
          const h2: Record<string, string> = { [c.tokenHeader ?? "Authorization"]: `${c.tokenPrefix ?? "Bearer "}${tok}` };
          if (uid) h2.userId = uid;
          if (mid) h2.merchantId = mid;
          const r2 = await fetch(c.baseUrl + c.probePath, { headers: h2, signal: AbortSignal.timeout(20000) });
          steps.push({ step: "探活", ok: r2.ok, message: `GET ${c.probePath} → HTTP ${r2.status}` });
        }
      } catch (e: any) { steps.push({ step: "登录", ok: false, message: e.message }); }
      return Response.json({ ok: steps.every((s) => s.ok), steps });
    },
    "POST /projects/delete": async (req) => {
      const { name, confirm } = await req.json();
      if (!name || !confirm) return Response.json({ error: "name 与 confirm:true 必填" }, { status: 400 });
      const dir = join(WF_ROOT, "projects", String(name));
      if (!existsSync(dir)) return Response.json({ error: `项目 ${name} 不存在` }, { status: 400 });
      const isCurrent = name === d.currentWorkspace();
      const cfg = (() => { try { return JSON.parse(readFileSync(join(dir, "workspace.json"), "utf8")); } catch { return {}; } })();
      const isPathMode = Boolean(cfg.path);
      if (!isPathMode) {
        rmSync(dir, { recursive: true, force: true });
      } else {
        for (const f of ["workspace.json", ".DS_Store"]) { try { unlinkSync(join(dir, f)); } catch {} }
        for (const sub of ["worktrees", "knowledge"]) { try { rmSync(join(dir, sub), { recursive: true, force: true }); } catch {} }
      }
      d.reloadSessions();
      if (isCurrent) {
        const rest = listWorkspaces().filter((w: any) => w.name !== name);
        d.setCurrentWorkspace(rest[0]?.name ?? "");
        writeFileSync(WS_CURRENT_FILE, `${d.currentWorkspace()}\n`);
        d.reloadSessions();
      }
      return Response.json({ ok: true, removedDir: !isPathMode });
    },
    "POST /projects/browse": async (req) => {
      const { runnerId, path } = await req.json();
      if (!runnerId) return Response.json({ error: "runnerId 必填" }, { status: 400 });
      const runner = listRunners().find((r) => r.id === String(runnerId));
      if (!runner || !runner.online) return Response.json({ error: "runner 不在线" }, { status: 400 });
      const dir = String(path ?? "").trim() || "~"; // 缺省成员本机 HOME
      // 超时须覆盖代理 poll 周期（缺省 30s；setup.sh plist 设 5s）——否则入队后等不到领取即超时
      // RemoteCallError 是 reject 路径（throw），必须 try/catch 转 502，否则裸 500
      let r;
      try {
        r = await enqueueForRunner({ tool: "ls", args: { path: dir }, pinnedRunnerId: String(runnerId), timeoutMs: 35_000 });
      } catch (e) {
        return Response.json({ error: (e as Error)?.message ?? "runner 无响应" }, { status: 502 });
      }
      if (!r.ok) return Response.json({ error: r.error }, { status: 502 });
      const entries = String(r.result ?? "").split("\n")
        .map((l) => l.trim()).filter(Boolean)
        .map((l) => ({ dir: l.startsWith("d "), name: l.replace(/^[dl-]\s+/, "") }));
      // path 原样回显（不做 homedir 替换——kernel 的 HOME 是服务器 /root 不是成员的；
      // "~" 与 "~/x" 前缀由 runner 侧 expandTilde 展开，UI 下钻拼接 ~/ 前缀即可）
      return Response.json({ ok: true, path: dir, entries });
    },
    "POST /projects/create": async (req) => {
      const body = await req.json();
      const { name, repo, path, baseBranch, runnerId, localPath, description, skipLocalCreate } = body as Record<string, string | undefined>;
      if (!name || !/^[a-zA-Z0-9][\w.-]*$/.test(name)) return Response.json({ error: "项目名必填，且只能含字母数字 . - _" }, { status: 400 });
      if (path && !existsSync(pathResolve(String(path)))) return Response.json({ error: `路径不存在：${path}` }, { status: 400 });
      if (runnerId) {
        // ── 模式 C 本机模式（第三形态）：云端零文件操作——不 mkdir 不 clone，只登记元数据；──
        //   项目文件留在成员本机，workspace.json 由 runner 在本地创建，执行时按 project 归属路由到该 runner。
        const rid = String(runnerId);
        const runner = listRunners().find((r) => r.id === rid);
        // D-2 边界修复：登记是账本操作。skipLocalCreate（客户端已在本机建好目录）时不再要求
        // runner 当下在线——执行时路由 guard 自然按在线状态路由，登记不需要「人此刻在场」。
        if (skipLocalCreate && !runner) return Response.json({ error: `runner ${rid} 未注册过（先在客户端连接一次）` }, { status: 400 });
        if (!skipLocalCreate && (!runner || !runner.online)) return Response.json({ error: `runner ${rid} 不在线或未注册（先在本机启动代理）` }, { status: 400 });
        // W v2 登记：项目 = 团队资产（git 元数据优先；runnerId/localPath 仅 v1 兼容）
        const extra = (body as Record<string, unknown>).workspaceConfig;
        const wc = (extra ?? {}) as Record<string, unknown>;
        const repoCfg = (wc.repo ?? (body as Record<string, unknown>).repo ?? {}) as Record<string, unknown>;
        const repoRemote = typeof repoCfg.remote === "string" && repoCfg.remote.trim() ? repoCfg.remote.trim()
          : typeof repo === "string" && repo.trim() ? repo.trim() : "";
        const reg = registerProject(String(name), rid, {
          ...(description ? { description: String(description) } : {}),
          // v2 团队元数据：repo（各终端自行 clone）+ worktree 基线
          ...(repoRemote ? { repo: { remote: repoRemote, ...(typeof repoCfg.mainBranch === "string" ? { mainBranch: repoCfg.mainBranch } : {}), ...(typeof repoCfg.developBranch === "string" ? { developBranch: repoCfg.developBranch } : {}) } } : {}),
          ...(typeof wc.worktreeBaseBranch === "string" ? { worktreeBaseBranch: wc.worktreeBaseBranch } : {}),
          ...(localPath ? { localPath: String(localPath) } : {}),
        });
        if (!reg.ok) return Response.json({ error: reg.error }, { status: reg.status });
        auditHere("project.register", String(name), `${repoRemote ? `团队项目 repo=${repoRemote}` : `runner=${runner?.name}(${rid})`} localPath=${localPath ? String(localPath) : "(各终端 ~/pi-projects)"}`);
        // 断点根治（复盘 #1/#2）：workspace.json 配置主副本写中心（会话装配依赖）。
        try {
          const cfg = { name: String(name), mode: "runner", ...(localPath ? { localPath: String(localPath) } : {}) };
          if (extra && typeof extra === "object") Object.assign(cfg, extra);
          const projDir = join(WF_ROOT, "projects", String(name));
          mkdirSync(projDir, { recursive: true });
          writeFileSync(join(projDir, "workspace.json"), JSON.stringify(cfg, null, 2) + "\n");
        } catch (e) {
          auditHere("project.runner.cfgsync.fail", String(name), `workspace.json 写中心失败: ${(e as Error).message.slice(0, 120)}`);
        }
        // D-4 边界修正：本机模式登记 = 纯账本操作，中心不再下发建目录命令。
        //   （旧实现下发 mkdir+cat 复合 bash → 客户端弹确认卡，用户在看板操作时注意不到 → 5 分钟超时报「拒绝」
        //    → 登记半途而废——这是「添加项目流程不通」的根因。）
        //   目录创建时机：首次开发回合由客户端建（届时确认一次即可），或用户手动建。
        return Response.json({
          ok: true, name, runner: rid,
          note: "已登记。项目目录（" + (localPath ? String(localPath) : "~/pi-projects/" + name) + "）将在首次开发时由你的客户端创建",
        });
      }
      const dir = join(WF_ROOT, "projects", name);
      mkdirSync(dir, { recursive: true });
      const cfgFile = join(dir, "workspace.json");
      if (existsSync(cfgFile)) return Response.json({ error: `项目 ${name} 已存在` }, { status: 409 });
      if (repo && !path) {
        const { execFileSync } = await import("node:child_process");
        try { execFileSync("git", ["clone", String(repo), join(dir, "repo")], { encoding: "utf8", timeout: 600_000 }); }
        catch (e: any) { rmSync(dir, { recursive: true, force: true }); return Response.json({ error: `clone 失败: ${(e.stderr ?? e.message ?? "").slice(0, 200)}` }, { status: 500 }); }
      } else if (!path) {
        mkdirSync(join(dir, "repo"), { recursive: true });
      }
      writeFileSync(cfgFile, `${JSON.stringify({ name, ...(path ? { path: pathResolve(String(path)) } : {}), ...(repo ? { repo: { remote: repo, mainBranch: baseBranch ?? "main" } } : {}), ...(!path && baseBranch ? { worktreeBaseBranch: baseBranch } : {}) }, null, 2)}\n`);
      d.setCurrentWorkspace(name);
      writeFileSync(WS_CURRENT_FILE, `${name}\n`);
      d.reloadSessions();
      return Response.json({ ok: true, current: d.currentWorkspace() });
    },
    "POST /schedule": async (req) => {
      const { name, cron, role, prompt, enabled = true, title, assignee, planStart, planEnd, status, once, notifyTargets } = await req.json();
      if (!ROLES[role]) return Response.json({ error: `未知角色 ${role}` }, { status: 400 });
      // F2-1：深度校验——字段数/步进 0（*/0→NaN 永不触发）/非数字/越界值/区间语法在保存入口拦住，
      // 不再落盘后静默不跑（任务从建就死、UI 还显示 enabled 挺好）
      const cronErr = validateCron(String(cron ?? ""));
      if (cronErr) return Response.json({ error: `cron 非法：${cronErr}` }, { status: 400 });
      // 推送目标校验：传了数组必须是已知 id（防拼错 id 静默不推——机制防呆）；删目标后的悬挂 id 在推送时跳过不报错
      let taskTargets: string[] | undefined;
      if (notifyTargets !== undefined) {
        if (!Array.isArray(notifyTargets) || notifyTargets.some((x) => typeof x !== "string"))
          return Response.json({ error: "notifyTargets 必须是字符串数组" }, { status: 400 });
        const known = new Set(loadNotifyTargets(WF_ROOT).map((t) => t.id));
        const unknown = notifyTargets.filter((x) => !known.has(x));
        if (unknown.length) return Response.json({ error: `未知推送目标：${unknown.join("、")}（先在频道页创建）` }, { status: 400 });
        taskTargets = notifyTargets.slice(0, 10);
      }
      const tasks = loadSched();
      // mergeSchedPatch：prev 字段铺底再覆盖提交值——行内编辑/表单保存不再抹掉 once/history/lastRun
      // （旧实现只回填 lastRun，once 被抹 = once 任务被编辑后变常驻任务）
      tasks[name] = mergeSchedPatch(tasks[name], { name, cron, role, prompt, enabled, title, assignee, planStart, planEnd, status, once, notifyTargets: taskTargets });
      saveSched(tasks);
      return Response.json(tasks[name]);
    },
    "POST /schedule/toggle": async (req) => {
      const { name, enabled } = await req.json();
      const tasks = loadSched();
      if (!tasks[name]) return Response.json({ error: `未知任务 ${name}` }, { status: 404 });
      tasks[name].enabled = enabled; saveSched(tasks);
      return Response.json(tasks[name]);
    },
    "DELETE /schedule": async (req) => {
      const { name } = await req.json();
      const tasks = loadSched();
      if (!tasks[name]) return Response.json({ error: `未知任务 ${name}` }, { status: 404 });
      delete tasks[name]; saveSched(tasks);
      return Response.json({ ok: true });
    },
    "POST /schedule/run": async (req) => {
      const { name } = await req.json();
      try { return Response.json(await d.runTask(name)); }
      catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /mcp/toggle": async (req) => {
      try {
        const { name, enabled } = await req.json();
        const connector = toggleMcp(d.workspaceFile(), name, enabled);
        return Response.json({ connector, reloadedSessions: d.reloadSessions() });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /mcp/test": async (req) => {
      const { name } = await req.json();
      const connector = listMcp(d.workspaceFile()).find((x) => x.name === name);
      return connector ? Response.json(await d.testMcp(connector)) : Response.json({ error: `未知 MCP ${name}` }, { status: 404 });
    },
    "POST /mcp/reload": () => Response.json({ reloadedSessions: d.reloadSessions() }),
    "POST /skills/toggle": async (req) => {
      try {
        const { name, enabled } = await req.json();
        const all = loadSkillsList(d.currentWorkspace()).map((x: any) => x.name);
        if (!all.includes(name)) return Response.json({ error: `未知技能 ${name}` }, { status: 404 });
        const cur = new Set(readWorkspaceSkills(d.workspaceFile()).disabled);
        enabled ? cur.delete(name) : cur.add(name);
        writeWorkspaceSkills(d.workspaceFile(), [...cur]);
        // F2-2：收敛影响面——只重建「能看到该技能」的角色会话（skills 白名单含它，或未设白名单=全量）。
        // 不再全量 reloadSessions（强杀所有会话、打断无关工单流式任务）；skipStreaming：流式中的标脏等空闲。
        const affected = Object.entries(ROLES)
          .filter(([, r]: any) => !r.skills?.length || r.skills.includes(name))
          .map(([n]) => n);
        const n = d.disposeSessionsOfRoles(affected, { skipStreaming: true });
        return Response.json({ name, enabled, reloadedSessions: n });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    // 技能删除 = 移入回收站（可恢复）。选根按词法路径：resolve(path) 必须是某根的直接子项（技能列表就扫直接子目录），
    // 嵌套路径/根本身/根外各自报清楚。条目分两类：
    // 软链接（用户级技能常链到 _shared 团队技能）：statSync 跟随链接确认目标是含 SKILL.md 的目录，然后只移链接本身
    //   （renameSync 动链接不动目标，共享本体原地保留），审计注明「软链接 → 目标」；悬空/目标非技能目录 → 400。
    // 普通目录：保留 realpath 包含检查（safeInsideBase，防中间目录软链逃逸根外）+ SKILL.md 校验后整目录移走。
    "DELETE /skills": async (req) => {
      try {
        const { path } = await req.json();
        if (!path || typeof path !== "string") return Response.json({ error: "path 必填（技能目录路径）" }, { status: 400 });
        const abs = pathResolve(path);
        let hit: { root: string; label: SkillRootEntry["label"] } | null = null;
        let nested: string | null = null; // 在某根内但不是直接子项（如 root/a/b）
        for (const r of skillRootEntries(d.currentWorkspace())) {
          const rootAbs = pathResolve(r.dir);
          if (abs === rootAbs) return Response.json({ error: "path 是技能根目录本身，拒绝删除" }, { status: 400 });
          if (!abs.startsWith(rootAbs + sep)) continue;
          const rest = abs.slice(rootAbs.length + sep.length);
          if (rest.includes(sep)) { nested ??= r.dir; continue; }
          hit = { root: rootAbs, label: r.label };
          break;
        }
        if (!hit) return Response.json({ error: nested ? `path 不是技能根 ${nested} 的直接子项（技能只扫直接子目录），拒绝删除` : "path 不在任何技能根目录内，拒绝删除" }, { status: 400 });
        let st: Stats;
        try { st = lstatSync(abs); } catch { return Response.json({ error: "path 不存在，无法删除" }, { status: 400 }); }
        const isLink = st.isSymbolicLink();
        let linkDetail = "";
        if (isLink) {
          let target: Stats;
          try { target = statSync(abs); } catch { return Response.json({ error: "软链接目标不存在（悬空链接），无法删除" }, { status: 400 }); }
          if (!target.isDirectory()) return Response.json({ error: "软链接目标不是目录，无法删除" }, { status: 400 });
          if (!existsSync(join(abs, "SKILL.md"))) return Response.json({ error: "软链接目标不含 SKILL.md，不是技能目录" }, { status: 400 });
          linkDetail = `软链接 → ${realpathSync(abs)}`; // 目标只校验不动：链接进回收站，团队共享本体保留
        } else {
          if (!st.isDirectory()) return Response.json({ error: "path 不是目录，无法删除" }, { status: 400 });
          const real = safeInsideBase(hit.root, abs); // realpath 包含检查：防中间目录软链逃逸根外
          if (!real) return Response.json({ error: "path 经 realpath 解析后不在所选技能根目录内，拒绝删除" }, { status: 400 });
          if (!existsSync(join(real, "SKILL.md"))) return Response.json({ error: "该目录不含 SKILL.md，不是技能目录" }, { status: 400 });
        }
        const t = new Date(); const pad = (n: number) => String(n).padStart(2, "0");
        const stamp = `${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}`;
        const trashRoot = skillsTrashRoot();
        mkdirSync(trashRoot, { recursive: true });
        const stem = `${stamp}-${hit.label}-${basename(abs)}`;
        let trash = join(trashRoot, stem);
        for (let i = 2; existsSync(trash); i++) trash = join(trashRoot, `${stem}-${i}`); // 重名自动加序号
        try { renameSync(abs, trash); } // 软链接条目：rename 动的是链接本身，目标不受影响
        catch (err) {
          if (isLink) throw err; // 链接不走复制兑底：cpSync 会把目标内容拷进来，语义错误
          cpSync(abs, trash, { recursive: true }); rmSync(abs, { recursive: true, force: true }); // 跨卷 rename（EXDEV）兑底
        }
        invalidateSkillParseCache(abs);
        auditHere("skills.delete", abs, linkDetail ? `${linkDetail} 回收:${trash}` : `原路径:${abs} 回收:${trash}`);
        return Response.json({ ok: true, trash });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /settings": async (req) => {
      try {
        const { defaultProvider, defaultModel, defaultThinkingLevel } = await req.json();
        const file = join(AGENT_DIR, "settings.json");
        const s = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
        if (defaultProvider) s.defaultProvider = defaultProvider;
        if (defaultModel) s.defaultModel = defaultModel;
        if (defaultThinkingLevel) s.defaultThinkingLevel = defaultThinkingLevel;
        writeFileSync(file, JSON.stringify(s, null, 2));
        d.reloadSessions();
        return Response.json({ ok: true, defaultProvider: s.defaultProvider, defaultModel: s.defaultModel });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "GET /notify-config": () => {
      const cfg = readNotifyConfig(AGENT_DIR);
      const envHook = process.env.WECOM_WEBHOOK;
      const active = resolveWecomWebhook(AGENT_DIR, envHook);
      return Response.json({
        wecomWebhook: cfg.wecomWebhook ? maskWebhook(cfg.wecomWebhook) : null,
        envFallback: envHook ? maskWebhook(envHook) : null,
        active: active ? maskWebhook(active) : null,
        pushEnabled: cfg.wecomPushEnabled !== false,
        source: cfg.wecomWebhook ? "settings" : envHook ? "env" : null,
      });
    },
    "POST /notify-config": async (req) => {
      try {
        const { wecomWebhook, wecomPushEnabled, clear } = await req.json();
        const file = join(AGENT_DIR, "settings.json");
        const s = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
        if (clear === true) delete s.wecomWebhook;
        else if (typeof wecomWebhook === "string" && wecomWebhook.trim()) {
          const v = wecomWebhook.trim();
          if (!/^https:\/\//.test(v)) return Response.json({ error: "webhook 必须是 https 地址" }, { status: 400 });
          s.wecomWebhook = v;
        }
        if (typeof wecomPushEnabled === "boolean") s.wecomPushEnabled = wecomPushEnabled;
        writeFileSync(file, JSON.stringify(s, null, 2));
        auditHere("notify.update", "wecom-webhook", `set:${!!s.wecomWebhook} pushEnabled:${s.wecomPushEnabled !== false}`);
        return Response.json({ ok: true, wecomWebhook: s.wecomWebhook ? maskWebhook(s.wecomWebhook) : null, pushEnabled: s.wecomPushEnabled !== false });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /notify-config/test": async () => {
      const hook = resolveWecomWebhook(AGENT_DIR, process.env.WECOM_WEBHOOK);
      if (!hook) return Response.json({ ok: false, err: "未配置推送（UI 与 env WECOM_WEBHOOK 均无值），或总开关已关" }, { status: 400 });
      const r = await sendWecomText(hook, "[pi-agent] 推送测试：通知链路正常，定时巡检报告将推送到本群。");
      return Response.json(r, { status: r.ok ? 200 : 400 });
    },
    "GET /notify-targets": () => {
      const targets = loadNotifyTargets(WF_ROOT);
      const sched = loadSched();
      return Response.json({ targets: targets.map((t) => ({
        ...t, webhook: maskWebhook(t.webhook),
        // 引用清单：删除/停用前把影响面前置给用户（P1）
        referencing: Object.values(sched).filter((s) => Array.isArray(s.notifyTargets) && s.notifyTargets.includes(t.id)).map((s) => s.name),
      })) });
    },
    "POST /notify-targets": async (req) => {
      try {
        const { id, name, webhook, enabled } = await req.json();
        const n = String(name ?? "").trim();
        const w = String(webhook ?? "").trim();
        if (!n) return Response.json({ error: "名称必填" }, { status: 400 });
        const targets = loadNotifyTargets(WF_ROOT);
        const existing = id ? targets.find((t) => t.id === id) : undefined;
        if (id && !existing) return Response.json({ error: `未知推送目标 ${id}` }, { status: 404 });
        // 编辑语义：webhook 留空 = 保留原值（列表回显是掩码值，原样回存会掩码落盘）；新建则必填
        if (w && !/^https:\/\//.test(w)) return Response.json({ error: "webhook 必须是 https 地址" }, { status: 400 });
        if (!w && !existing) return Response.json({ error: "webhook 必填" }, { status: 400 });
        const tid = existing ? existing.id : randomUUID().slice(0, 8);
        const next = { id: tid, name: n, type: "wecom-webhook" as const, webhook: w || existing!.webhook, enabled: enabled !== false };
        // 顺序稳定（P2）：编辑在原位替换，不 filter+append 重排
        const idx = targets.findIndex((t) => t.id === tid);
        if (idx >= 0) { const copy = [...targets]; copy[idx] = next; saveNotifyTargets(WF_ROOT, copy); }
        else saveNotifyTargets(WF_ROOT, [...targets, next]);
        auditHere("notify.target.save", tid, `name:${n} enabled:${next.enabled} webhook:${w ? "replaced" : "unchanged"}`);
        return Response.json({ ok: true, target: { ...next, webhook: maskWebhook(next.webhook) } });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "DELETE /notify-targets": async (req) => {
      try {
        const { id } = await req.json();
        const targets = loadNotifyTargets(WF_ROOT);
        const rest = targets.filter((t) => t.id !== id);
        if (rest.length === targets.length) return Response.json({ error: `未知推送目标 ${id}` }, { status: 404 });
        saveNotifyTargets(WF_ROOT, rest);
        auditHere("notify.target.delete", String(id));
        return Response.json({ ok: true });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /notify-targets/test": async (req) => {
      const { id } = await req.json();
      const t = loadNotifyTargets(WF_ROOT).find((x) => x.id === id);
      if (!t) return Response.json({ ok: false, err: `未知推送目标 ${id}` }, { status: 404 });
      const r = await sendWecomText(t.webhook, `[pi-agent] 推送测试：目标「${t.name}」链路正常。`);
      return Response.json(r, { status: r.ok ? 200 : 400 });
    },
    "POST /providers/discover": async (req) => {
      try {
        const { baseUrl, apiKey, api = "openai-completions" } = await req.json();
        if (!baseUrl || !apiKey) return Response.json({ error: "Base URL 和 API Key 必填" }, { status: 400 });
        const result = await discoverProviderModels(baseUrl, apiKey, api);
        const models = toStoredModels("preview", result.baseUrl, result.models, api).map((m) => m.id);
        return Response.json({ ok: true, endpoint: result.endpoint, baseUrl: result.baseUrl, count: models.length, models });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /providers": async (req) => {
      try {
        const { name, apiKey, baseUrl, api, models = [] } = await req.json();
        if (!name) return Response.json({ error: "供应商名称必填" }, { status: 400 });
        const store = loadStore(MODELS_FILE);
        const existing = listProviders().find((x) => x.name === name);
        const effApi = (api ?? existing?.api ?? "openai-completions") as ProviderApi;
        if (!existing) {
          // 新增：key/baseUrl/模型必填
          if (!apiKey) return Response.json({ error: "新供应商 API Key 必填" }, { status: 400 });
          if (!baseUrl || !models.length) return Response.json({ error: "添加供应商前，请至少添加一个模型" }, { status: 400 });
        } else if (!apiKey && !baseUrl && !models.length) {
          return Response.json({ error: "没有需要修改的字段（填 API Key 或 Base URL）" }, { status: 400 });
        }
        if (apiKey) saveProviderKey(name, apiKey, { authPath: authPathFor(currentOperator()) }); // A3：key 写本人 auth 文件（目录/模型配置仍团队共享）
        // 配置变更：新增必有；编辑时任一给了就按「新 baseUrl + 现存模型目录」重写（上下文/输出设置保留）
        const wantConfig = !existing || Boolean(baseUrl || models.length || (api && api !== existing.api));
        if (wantConfig) {
          const effBase = baseUrl ?? existing?.baseUrl ?? "";
          if (!effBase) return Response.json({ error: "baseUrl 必填" }, { status: 400 });
          let effModels = store[name]?.models ?? [];
          if (models.length) {
            const ids = models.map((m: any) => typeof m === "string" ? m : m.id).filter(Boolean);
            const overrides: Record<string, { contextWindow?: number; maxTokens?: number }> = {};
            for (const m of models) if (typeof m === "object" && m.id) overrides[m.id] = { contextWindow: m.contextWindow, maxTokens: m.maxTokens };
            effModels = toStoredModels(name, effBase, ids, effApi, overrides).map((m) => ({ ...m, ...normalizeContext(m) }));
          } else {
            // 只改地址/格式：保留现存模型目录，但刷平每条内嵌的 baseUrl/api（listProviders 回退读取用）
            effModels = effModels.map((m: any) => ({ ...m, baseUrl: effBase.replace(/\/+$/, ""), api: effApi }));
          }
          if (!effModels.length && existing?.models?.length) {
            const overrides: Record<string, { contextWindow?: number; maxTokens?: number }> = {};
            for (const m of existing.models) { const x = m as any; overrides[m.id] = { contextWindow: x.contextWindow, maxTokens: x.maxTokens }; }
            effModels = toStoredModels(name, effBase, existing.models.map((m) => m.id), effApi, overrides);
          }
          if (!effModels.length) return Response.json({ error: "没有可用的文本对话模型" }, { status: 400 });
          store[name] = { ...(store[name] ?? {}), models: effModels, checkedAt: Date.now() };
          writeFileSync(MODELS_FILE, JSON.stringify(store, null, 2));
          writeCustomProviderConfig(name, effBase, effModels, effApi);
        }
        d.reloadSessions();
        auditHere("providers.write", String(name), `apiKey:${apiKey ? "set" : "unchanged"} baseUrl:${baseUrl ? "set" : "unchanged"} models:${models.length}`); // A2：providers 变更审计
        return Response.json({ ok: true });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    // 删除自定义供应商：目录/密钥/自定义配置三处一起摘；被角色或内核默认引用时拦下（409）
    "DELETE /providers": async (req) => {
      try {
        const { name } = await req.json();
        if (!name) return Response.json({ error: "供应商名称必填" }, { status: 400 });
        const usages = providerUsages(String(name));
        if (usages.length) return Response.json({ error: `供应商 ${name} 正在被引用，先改掉：${usages.map((u) => `${u.where} ${u.detail}`).join("；")}` }, { status: 409 });
        const r = deleteProvider(String(name), { authPath: authPathFor(currentOperator()) }); // A3：密钥从本人 auth 文件摘
        d.reloadSessions();
        auditHere("providers.delete", String(name), r.removed.join("、"));
        return Response.json({ ok: true, removed: r.removed });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    // 清理 pi 内置注册表写入的未配置目录条目（无密钥且非自定义）；被角色/内核默认引用的自动跳过
    "POST /providers/prune": async () => {
      try {
        const r = pruneUnconfiguredProviders();
        if (r.pruned.length) d.reloadSessions();
        if (r.pruned.length) auditHere("providers.prune", "unconfigured", r.pruned.join("、"));
        return Response.json({ ok: true, pruned: r.pruned, skipped: r.skipped });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /providers/models": async (req) => {
      try {
        const { name } = await req.json();
        const result = await d.refreshProviderModelsAndReload(name);
        auditHere("providers.models", String(name), `${result.models.length} 模型`);
        return Response.json({ ok: true, count: result.models.length, ...result });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /providers/test": async (req) => {
      const { name } = await req.json();
      const authPath = authPathFor(currentOperator()); // A3：探测本人 key
      const p = listProviders({ authPath }).find((x) => x.name === name);
      if (!p) return Response.json({ error: `未知供应商 ${name}` }, { status: 404 });
      // F1-2：auth 损坏甄别必须前置——listProviders 已按空配置降级，不先拏坏损会被下面的「未配置密钥」误导成业务失败而非配置损坏
      if (existsSync(authPath)) {
        try { JSON.parse(readFileSync(authPath, "utf8")); }
        catch (e: any) { return Response.json({ ok: false, message: `auth 文件已损坏：${e.message}（修复或删除该文件后重试）` }, { status: 400 }); }
      }
      if (!p.hasKey || !p.baseUrl) return Response.json({ ok: false, message: !p.hasKey ? "未配置密钥" : "无 baseUrl" });
      const key = existsSync(authPath) ? JSON.parse(readFileSync(authPath, "utf8"))[name]?.key : undefined; // 上方已验健康，不再抛
      if (!key) return Response.json({ ok: false, message: "auth 里没有该供应商的密钥" }, { status: 400 });
      // F3：抽样最多 3 个模型（首/中/末；不足 3 个全测），逐模型最小请求，逐个报 ok/延迟/错误摘要
      const baseUrl = p.baseUrl.replace(/\/$/, "");
      const endpoint = p.api === "anthropic-messages" ? `${baseUrl}/messages` : p.api === "openai-responses" ? `${baseUrl}/responses` : `${baseUrl}/chat/completions`;
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (p.api === "anthropic-messages") { headers["x-api-key"] = key; headers["anthropic-version"] = "2023-06-01"; }
      else headers.authorization = `Bearer ${key}`;
      const bodyOf = (model: string) => p.api === "anthropic-messages"
        ? { model, messages: [{ role: "user", content: "hi" }], max_tokens: 1 }
        : p.api === "openai-responses"
          ? { model, input: "hi", max_output_tokens: 1 }
          : { model, messages: [{ role: "user", content: "hi" }], max_tokens: 1 };
      const models = await Promise.all(sampleProviderModels(p.models).map(async (id) => {
        const t0 = Date.now();
        try {
          const r = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(bodyOf(id)), signal: AbortSignal.timeout(15000) });
          const contentType = r.headers.get("content-type") ?? "";
          const validJson = contentType.includes("json");
          const ok = r.ok && validJson;
          return { id, ok, ms: Date.now() - t0, ...(ok ? {} : { error: (validJson ? `HTTP ${r.status}` : `HTTP ${r.status} 但返回 ${contentType || "非 JSON"}，请检查 baseUrl`).slice(0, 160) }) };
        } catch (e: any) { return { id, ok: false, ms: Date.now() - t0, error: String(e.message ?? e).slice(0, 160) }; }
      }));
      const passed = models.filter((m) => m.ok).length;
      const result: ProviderTestResult = { at: new Date().toISOString(), total: models.length, passed, models };
      // F3：结果持久化——按供应商存最近一次（含时间戳），GET /providers 经 listProviders 透出；落盘失败不拦测试返回
      try { saveProviderTestResult(String(name), result); } catch (e: any) { console.error(`[provider] 测试结果落盘失败：${(e as Error).message}`); }
      const failNote = models.find((m) => !m.ok)?.error;
      return Response.json({
        ok: passed > 0 && passed === models.length,
        message: `${passed}/${models.length} 个模型通过${passed > 0 && passed < models.length ? `；首个失败：${failNote ?? ""}` : !passed && failNote ? `：${failNote}` : ""}`,
        ...result,
      });
    },
"PUT /memory/global": async (req) => {
      const { url } = await req.json();
      if (typeof url !== "string") return Response.json({ error: "url 必填（空串=清除）" }, { status: 400 });
      writeMemoryGlobal(MEMORY_GLOBAL_FILE, url.trim());
      return Response.json({ ok: true, active: Boolean(d.memCfgCurrent()) });
    },
"PUT /memory/project": async (req) => {
      try {
        const { enabled, scope } = await req.json();
        if (typeof enabled !== "boolean") return Response.json({ error: "enabled 必须为布尔" }, { status: 400 });
        writeMemoryProject(d.workspaceFile(), { enabled, scope: typeof scope === "string" ? scope.trim() : "" });
        return Response.json({ ok: true, active: Boolean(d.memCfgCurrent()), reloadedSessions: d.reloadSessions() });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
"GET /memory/list": async (req) => {
      const mc = d.memCfgCurrent();
      if (!mc) return Response.json({ error: "记忆未启用（检查 mem0 地址与项目开关）" }, { status: 400 });
      // F2-5：分页参数（page/pageSize）——不再 500 条静默截断（切片在 memory.memList，含 total/hasMore）
      const sp = new URL(req.url).searchParams;
      try { return Response.json({ scope: mc.scope, ...(await memList(mc, { page: Number(sp.get("page")) || 1, pageSize: Number(sp.get("pageSize")) || 50 })) }); }
      catch (e: any) { return Response.json({ error: `mem0 不可达：${e.message}` }, { status: 502 }); }
    },
    // F2-5：语义搜索路由（后端 memSearch 通道）——UI 接真检索，替换前端子串过滤
    "POST /memory/search": async (req) => {
      const mc = d.memCfgCurrent();
      if (!mc) return Response.json({ error: "记忆未启用" }, { status: 400 });
      try {
        const { query, limit } = await req.json();
        if (typeof query !== "string" || !query.trim()) return Response.json({ error: "query 必填" }, { status: 400 });
        const lim = Number(limit) > 0 ? Math.min(Math.floor(Number(limit)), 20) : 6;
        // §1 审查修复：UI 人工检索不算召回（与 meta.ts 健康探测同口径）——否则「越搜→权重越高」自增强污染评分
        const hits = await memSearch(mc, query.trim(), lim, { record: false });
        return Response.json({ scope: mc.scope, hits });
      } catch (e: any) { return Response.json({ error: `mem0 不可达：${e.message}` }, { status: 502 }); }
    },
"POST /memory/add": async (req) => {
      const mc = d.memCfgCurrent();
      if (!mc) return Response.json({ error: "记忆未启用" }, { status: 400 });
      try {
        const { text, kind, reqId } = await req.json();
        if (typeof text !== "string" || !text.trim()) return Response.json({ error: "text 必填" }, { status: 400 });
        // G4 写入分级：请求可指定 kind（correction/convention/episodic）；未指定按内容判定（纠偏类词 → correction，其余 convention）
        // F3 记忆：抽取阶段态经现成 SSE 总线广播（排队→抽取中→完成/失败）；reqId 由前端生成回传，只认自己的流（多端互不串台）。
        // memAdd 走 LLM 抽取实测 ~10s，响应契约不变：抽取完成才回 {ok:true}（旧客户端无感）。
        const stageEv = (stage: string, extra: Record<string, unknown> = {}) => emit({ key: "memory", type: "memory-add", stage, scope: mc.scope, reqId: typeof reqId === "string" ? reqId : undefined, at: Date.now(), ...extra });
        stageEv("queued");
        stageEv("extracting");
        try {
          await memAdd(mc, text.trim(), "", undefined, kind === "correction" || kind === "convention" || kind === "episodic" ? kind : memoryKindOf(text));
          stageEv("done");
          return Response.json({ ok: true, stage: "done" });
        } catch (e: any) {
          // 审查：帧对所有客户端可见——只带 stage/reqId + 脱敏短原因（不含地址/密钥）；完整错误只进服务端日志（HTTP 响应仍回本人，同旧）
          console.error(`[memory] 手动添加抽取失败（scope=${mc.scope}）：${e?.message ?? e}`);
          stageEv("failed", { reason: sanitizeMemError(String(e?.message ?? e)) });
          return Response.json({ error: `写入失败：${e.message}` }, { status: 502 });
        }
      } catch (e: any) { return Response.json({ error: `写入失败：${e.message}` }, { status: 502 }); }
    },
"DELETE /memory/item": async (req) => {
      const mc = d.memCfgCurrent();
      if (!mc) return Response.json({ error: "记忆未启用" }, { status: 400 });
      const id = new URL(req.url).searchParams.get("id");
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      try { await memDelete(mc, id); return Response.json({ ok: true }); }
      catch (e: any) { return Response.json({ error: `删除失败：${e.message}` }, { status: 502 }); }
    },
    // F3：知识库 _index.md 全文保存（textarea 编辑入口）。冲突检测：打开时的内容指纹 ≠ 磁盘现值 → 409，
    // 带回磁盘现文与差异概要（+新增/-删除行），前端提示重新加载——绝不静默覆盖他人改动。
    "PUT /knowledge/index": async (req) => {
      try {
        const { content, hash } = await req.json();
        if (typeof content !== "string" || typeof hash !== "string") return Response.json({ error: "content 与 hash 必填" }, { status: 400 });
        const file = knowledgeIndexFile(d.currentWorkspace()); // 路径解析走 safeInsideBase 双防线，越界 400
        if (!file) return Response.json({ error: "路径越界" }, { status: 400 });
        const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
        const curHash = contentHash(cur);
        if (hash !== curHash) return Response.json({ error: "索引已被其他修改更新，请重新加载后再保存", currentHash: curHash, current: cur, diff: diffSummary(cur, content) }, { status: 409 });
        mkdirSync(dirname(file), { recursive: true }); // 首次保存时 knowledge/ 目录可能还不存在
        const tmp = `${file}.tmp`; // 原子写：临时文件 + rename（对齐 saveSched 模式），写中途 kill 不留半截文件
        writeFileSync(tmp, content);
        renameSync(tmp, file);
        return Response.json({ ok: true, hash: contentHash(content) });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    "POST /workspaces/select": async (req) => {
      const { name } = await req.json();
      // D-2 边界：本机模式项目（projects-registry 登记）也是合法工作区——数据在成员本机，
      // 云端无目录但工单/路由归属都在登记表。目录、agents、登记表三处任一命中即可选。
      const { getRegistered } = require("../core/projects-registry") as { getRegistered: (n: string) => { name: string } | null };
      if (!existsSync(join(WF_ROOT, "projects", String(name))) && !existsSync(join(WF_ROOT, "agents", String(name))) && !getRegistered(String(name))) {
        return Response.json({ error: `未知工作区 ${name}` }, { status: 404 });
      }
      d.setCurrentWorkspace(String(name));
      writeFileSync(WS_CURRENT_FILE, `${String(name)}\n`);
      d.reloadSessions();
      return Response.json({ current: d.currentWorkspace() });
    },
    // 统一决策阶段三·任务 2：批准名单受控配置（默认空=禁止批准，approveItems fail-closed）。
    // 名单按工作区隔离（allowlist/<workspace>.json，账号稳定编号 da-*，非姓名——换名不换号），
    // 此处读写当前工作区；POST 变更审计一条（谁在何时改了哪家的名单）。鉴权沿用 kernel 统一 authGate。
    "GET /admin/decision-allowlist": () => {
      const workspace = d.currentWorkspace();
      return Response.json({ workspace, accountIds: getApproveAllowlist(workspace) });
    },
    "POST /admin/decision-allowlist": async (req) => {
      try {
        const { accountIds } = await req.json();
        if (!Array.isArray(accountIds) || !accountIds.every((x: unknown) => typeof x === "string")) {
          return Response.json({ error: "accountIds 必填且需为 string 数组（账号稳定编号，非姓名）" }, { status: 400 });
        }
        const workspace = d.currentWorkspace();
        setApproveAllowlist(workspace, accountIds);
        auditHere("decision.allowlist", workspace, `accountIds:[${(accountIds as string[]).join(",")}] 共 ${accountIds.length} 条`);
        return Response.json({ ok: true, workspace, accountIds });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
});
