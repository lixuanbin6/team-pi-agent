// projects-registry.ts — 模式 C：中心项目注册表（本机模式项目：云端只登记元数据，文件留在成员本机）
// 架构依据：product/ARCH-HYBRID-2026-12-19.md v2（模式 C）——POST /projects/create 的第三形态 runner：
//   {name, runnerId, localPath} → 云端不 clone 不 mkdir（路径语义由 runner 侧解释），workspace.json 由
//   runner 在本地创建；工单执行时 runnerRouteGuard 按 project 归属路由到该 runner（「本项目的执行节点」）。
// 存储语义对齐 runner-hub.ts（runners.json）：WF_ROOT/projects-registry.json，权限 600，tmp+rename 原子写；
//   每次读写直读文件（登记/看板量级远不需要缓存，简单正确优先）；单测经 opts.file 注入独立文件。
// unregisterProject 的活跃工单检查读 state.json（tickets），工单仍挂着的项目不给删（防执行路由悬空）。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { join, dirname } from "node:path";
import { WF_ROOT, STATE_FILE } from "./paths";
import { listRunners } from "./runner-hub";

export const PROJECTS_REGISTRY_FILE = join(WF_ROOT, "projects-registry.json");
/** 单测/多实例可注入独立文件（env 在 paths.ts 加载期已回填，显式设置优先——同 runnersFile 模式） */
export const projectsRegistryFile = () => process.env.TEAM_PI_PROJECTS_REGISTRY_FILE ?? PROJECTS_REGISTRY_FILE;

/** 项目名合法形态：与 /projects/create 既有正则同款（字母数字开头，字母数字 . - _） */
export const PROJECT_NAME_RE = /^[a-zA-Z0-9][\w.-]*$/;

/** 本机模式项目在成员本机的缺省目录（localPath 缺省时 runner 侧展开 $HOME；中心不解释路径） */
export const DEFAULT_LOCAL_DIR_PREFIX = "$HOME/pi-projects";

export interface RegisteredProject {
  name: string;
  registeredAt: string; // ISO 时间戳
  description?: string;
  // ---- W 批次（2026-12-24）：项目 = 团队资产（git 元数据），与机器无关 ----
  /** git 远端（团队共享；各终端自行 clone——「读不到就自己拉代码」） */
  repo?: { remote: string; mainBranch?: string; developBranch?: string };
  /** 工单 worktree 的基线分支（缺省 main；中心只记逻辑标识，路径各终端解析） */
  worktreeBaseBranch?: string;
  // ---- v1 兼容字段（历史登记的机器绑定；新登记不再写入，读取兼容） ----
  /** @deprecated v1 机器绑定——v2 项目属团队，任何成员终端可执行 */
  runnerId?: string;
  /** @deprecated v1 登记机器路径——v2 各终端自己的 ~/pi-projects/<name> */
  localPath?: string;
}

/** projects-registry.json 落盘形态：{name: RegisteredProject} 顶层映射（与注册表概念一一对应） */
interface RegistryStore { [name: string]: RegisteredProject }

export interface RegistryOpts {
  file?: string;
  /** projects/ 根（同名目录冲突检测用；缺省 WF_ROOT/projects，单测注入） */
  projectsRoot?: string;
  now?: number;
}

// ---------- 存取 ----------
function readStore(file: string): RegistryStore {
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: RegistryStore = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const o = v as Record<string, unknown>;
      // W v2：项目条目 = name + registeredAt（repo 元数据可选——旧条目无 repo 仍可读，执行侧回退旧路径语义）
      if (typeof o.registeredAt !== "string" || !o.registeredAt) continue;
      const entry: RegisteredProject = { name: k, registeredAt: o.registeredAt };
      if (typeof o.description === "string" && o.description) entry.description = o.description;
      if (o.repo && typeof o.repo === "object" && !Array.isArray(o.repo)) {
        const r = o.repo as Record<string, unknown>;
        if (typeof r.remote === "string" && r.remote.trim()) {
          entry.repo = {
            remote: r.remote.trim(),
            ...(typeof r.mainBranch === "string" && r.mainBranch ? { mainBranch: r.mainBranch } : {}),
            ...(typeof r.developBranch === "string" && r.developBranch ? { developBranch: r.developBranch } : {}),
          };
        }
      }
      if (typeof o.worktreeBaseBranch === "string" && o.worktreeBaseBranch) entry.worktreeBaseBranch = o.worktreeBaseBranch;
      // v1 兼容读（旧登记的机器绑定字段——新代码不再消费，但保留不丢）
      if (typeof o.runnerId === "string" && o.runnerId.trim()) entry.runnerId = o.runnerId.trim();
      if (typeof o.localPath === "string" && o.localPath) entry.localPath = o.localPath;
      out[k] = entry;
    }
    return out;
  } catch (e) {
    console.error(`[projects-registry] projects-registry.json 解析失败，按空表处理: ${(e as Error)?.message ?? e}`);
    return {};
  }
}

/** 原子写（tmp + rename 同目录替换）+ 600：半截文件/组可读两种事故都不发生（同 runner-hub writeStore） */
function writeStore(file: string, store: RegistryStore): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n");
  try { chmodSync(tmp, 0o600); } catch { /* chmod 失败不阻断（单用户机器上 umask 通常已收紧） */ }
  renameSync(tmp, file);
}

/**
 * 登记本机模式项目。冲突检测双源：
 *   · projects/ 已存在同目录名 → 409（该名字已被云端工作区占用，两形态互斥）；
 *   · 注册表已有同名 → 409（重复登记）。
 * 返回 union（同 runner-hub heartbeat 口径）：路由层按 status 透传。
 */
export function registerProject(
  name: string,
  runnerId: string,
  opts: RegistryOpts & { description?: string; localPath?: string; repo?: { remote: string; mainBranch?: string; developBranch?: string }; worktreeBaseBranch?: string } = {},
): { ok: true; project: RegisteredProject } | { ok: false; error: string; status: 400 | 409 } {
  const nm = String(name ?? "");
  if (!nm || !PROJECT_NAME_RE.test(nm)) {
    return { ok: false, error: "项目名必填，且只能含字母数字 . - _", status: 400 };
  }
  // W v2：runnerId 可选（项目 = 团队资产，任何成员终端可执行；v1 传了仅作兼容记录）
  const rid = String(runnerId ?? "").trim();
  // D-2 边界修复：不再校验云端 projects/ 目录同名——两形态并存合法。
  const file = opts.file ?? projectsRegistryFile();
  const store = readStore(file);
  if (store[nm]) {
    return { ok: false, error: `项目 ${nm} 已登记${store[nm].repo ? "（团队项目）" : `（runner=${store[nm].runnerId ?? "?"}）`}——重复登记`, status: 409 };
  }
  const now = opts.now ?? Date.now();
  const project: RegisteredProject = {
    name: nm,
    registeredAt: new Date(now).toISOString(),
    ...(opts.description ? { description: String(opts.description) } : {}),
    // W v2：git 元数据（团队共享）——登记时录入，各终端按需 clone
    ...(opts.repo?.remote ? { repo: opts.repo } : {}),
    ...(opts.worktreeBaseBranch ? { worktreeBaseBranch: String(opts.worktreeBaseBranch) } : {}),
    // v1 兼容（机器绑定字段；新登记无 runnerId 时不写）
    ...(rid ? { runnerId: rid } : {}),
    ...(opts.localPath ? { localPath: String(opts.localPath) } : {}),
  };
  store[nm] = project;
  writeStore(file, store);
  return { ok: true, project };
}

/** 单条查询（路由守卫消费点）：项目登记的 runner 归属；未登记 → undefined */
export function getProjectRunner(name: string, opts: RegistryOpts = {}): RegisteredProject | undefined {
  const file = opts.file ?? projectsRegistryFile();
  return readStore(file)[String(name ?? "")];
}

/** 看板用列表：registeredAt 新→旧；join runners.json 出 runnerName/runnerOnline（在线判定同 hub 90s 窗口） */
export function getRegistered(name: string): RegisteredProject | null {
  return readStore(projectsRegistryFile())[String(name ?? "")] ?? null;
}

export function listRegistered(opts: RegistryOpts & { runnersFile?: string } = {}): (RegisteredProject & { runnerName?: string; runnerOnline: boolean })[] {
  const file = opts.file ?? projectsRegistryFile();
  const runners = new Map(listRunners({ ...(opts.runnersFile ? { file: opts.runnersFile } : {}), ...(opts.now !== undefined ? { now: opts.now } : {}) }).map((r) => [r.id, r]));
  return Object.values(readStore(file))
    .map((p) => {
      const r = p.runnerId ? runners.get(p.runnerId) : undefined;
      return { ...p, ...(r ? { runnerName: r.name } : {}), runnerOnline: r?.online === true };
    })
    .sort((a, b) => (a.registeredAt < b.registeredAt ? 1 : a.registeredAt > b.registeredAt ? -1 : a.name < b.name ? -1 : 1));
}

/**
 * 活跃工单判定（unregisterProject 闸门）：state.json 里 project 指到该项目、未归档、且未到 done 的工单。
 * done 是唯一终态（workflow.ts Stage 枚举；cased/testing/deployed 仍是活跃推进态——删了项目执行路由就悬空）。
 */
export function activeTicketsFor(name: string, stateFile: string = STATE_FILE): { id: string; stage?: string }[] {
  if (!existsSync(stateFile)) return [];
  try {
    const s = JSON.parse(readFileSync(stateFile, "utf8")) as { tickets?: Record<string, { project?: string; archived?: boolean; stage?: string }> };
    return Object.entries(s.tickets ?? {})
      .filter(([, t]) => t?.project === name && t.archived !== true && t.stage !== "done")
      .map(([id, t]) => ({ id, stage: t.stage }));
  } catch { return []; }
}

/** 注销：未登记 → 404；仍有活跃工单 → 409（列出工单 id）。删除即元数据移除（本机文件不受影响） */
export function unregisterProject(
  name: string,
  opts: RegistryOpts & { stateFile?: string } = {},
): { ok: true } | { ok: false; error: string; status: 404 | 409 } {
  const nm = String(name ?? "");
  const file = opts.file ?? projectsRegistryFile();
  const store = readStore(file);
  if (!store[nm]) return { ok: false, error: `项目 ${nm} 未登记在本机模式`, status: 404 };
  const active = activeTicketsFor(nm, opts.stateFile);
  if (active.length) {
    return { ok: false, error: `项目 ${nm} 仍有 ${active.length} 个活跃工单（${active.map((t) => t.id).slice(0, 5).join("、")}）——先推进到 done 或归档后再注销`, status: 409 };
  }
  delete store[nm];
  writeStore(file, store);
  return { ok: true };
}

/**
 * 本机工作区创建命令（H2 通知创建下发用）：mkdir -p + heredoc 写 workspace.json。
 *   · localPath 给定 → 单引号转义（字面路径，不展开）；缺省 → $HOME/pi-projects/<name>（name 已过
 *     PROJECT_NAME_RE，无 shell 元字符，不引号以便 $HOME 展开）。
 *   · JSON 走 heredoc 带引号定界符（'…'）原样落盘，不含任何展开面。
 * runner 侧 bash 确认卡照常——用户本机确认后才真正建目录。
 */
export function localWorkspaceCreateCommand(name: string, localPath?: string): string {
  const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const dir = localPath?.trim() ? localPath.trim() : `${DEFAULT_LOCAL_DIR_PREFIX}/${name}`;
  const dirArg = localPath?.trim() ? q(dir) : dir;
  const json = JSON.stringify({ name, mode: "runner", ...(localPath?.trim() ? { localPath: localPath.trim() } : {}) }, null, 2);
  return `mkdir -p ${dirArg} && cat > ${dirArg}/workspace.json <<'TEAM_PI_WS_EOF'\n${json}\nTEAM_PI_WS_EOF`;
}
