// agents-ws.ts — agent 工作区产品化路由（PLAN-AGENTS-WS：阶段 1 CRUD/文件管理 7 条 + 阶段 3 备份 3 条）
//   GET    /agents/workspaces         概览列表（current + 每工作区 hasConfig/计数/字节）
//   POST   /agents/workspaces/create  创建（不自动切换当前工作区；可选 skills symlink all-or-nothing）
//   DELETE /agents/workspaces         删除 = 强制快照 + 移入回收目录（当前工作区有流式会话须 force）
//   GET    /agents/files              scripts|prompts 平铺一层列表（binary 置灰依据）
//   GET    /agents/files/read         读文本（256KB 截断 + truncated；NUL 嗅探拒二进制）
//   PUT    /agents/files              写文本（512KB 上限；hash 冲突 409 复刻 PUT /knowledge/index）
//   DELETE /agents/files              单文件移入回收目录
// 阶段 3 备份三路由（PLAN §1.3：独立快照，不扩 sync-bootstrap）：
//   POST   /agents/workspaces/backup  手工备份（快照 + 20 份裁剪）
//   GET    /agents/workspaces/backups 清单（新→旧，含 files/bytes）
//   POST   /agents/workspaces/restore 回滚（confirm:true；当前工作区 409 先切走；覆盖前强制 preRestore 快照，无旁路）
// kernel 可变状态经 deps 注入，不 import kernel（防环，照 meta.ts 头注释惯例）；路由表是精确键 Record，
// 参数一律 query/body 传（同 GET /knowledge/file），不动 kernel fetch 层。
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync, cpSync, statSync, lstatSync, readdirSync, symlinkSync } from "node:fs";
import { join, dirname, basename, resolve as pathResolve } from "node:path";
import { WF_ROOT, WS_CURRENT_FILE } from "../core/paths";
import { listWorkspaces } from "../core/workspace";
import { auditHere } from "../core/audit";
import { contentHash, diffSummary, safeInsideBase } from "./meta";
import {
  agentWsRoot, agentWsExists, listAgentWorkspaces, isTextFile, TEXT_EXTS, headHasNul, readFileHead,
  READ_LIMIT, WRITE_LIMIT, agentTrashRoot, nextStampedDir, snapshotAgentWs,
} from "../core/agents-ws";
import {
  createBackup, listBackups, pruneBackups, restoreBackup, resolveBackupEntry,
} from "../core/agents-backup";
import type { RouteTable } from "./types";

export interface AgentsWsDeps {
  currentWorkspace: () => string;
  setCurrentWorkspace: (name: string) => void;
  reloadSessions: () => number;
  streamingSessions: () => string[]; // 流式会话 key 清单（`${ticketId}:${role}`）
}

// 文件管理 dir 白名单（风险表 #1：三道防护之一；skills 由 DELETE /skills 专管，workspace.json 由 create 生成，都不开文件口子）
const FILE_DIRS = ["scripts", "prompts"];

export const agentsWsRoutes = (d: AgentsWsDeps): RouteTable => {
  // 文件四端点统一三步前置：dir 白名单 → ws 存在性 → safeInsideBase 双防线（词法前缀 + realpath，穿越/symlink 逃逸都拒）。
  // ws 缺省取当前工作区；rel 传了就一并解析出绝对路径 full（不存在时 safeInsideBase 按字面放行，404 交给上层）。
  const precheck = (wsQ: unknown, dirQ: unknown, rel?: unknown): { ws: string; dir: string; base: string; full?: string } | Response => {
    const dir = typeof dirQ === "string" ? dirQ : "";
    if (!FILE_DIRS.includes(dir)) return Response.json({ error: `dir 必须是 ${FILE_DIRS.join(" 或 ")}` }, { status: 400 });
    const ws = (typeof wsQ === "string" && wsQ) || d.currentWorkspace();
    if (!ws) return Response.json({ error: "ws 必填（无当前工作区）" }, { status: 400 });
    if (!agentWsExists(ws)) return Response.json({ error: `工作区 ${ws} 不存在` }, { status: 400 });
    const base = join(WF_ROOT, "agents", ws, dir);
    if (rel === undefined) return { ws, dir, base };
    if (typeof rel !== "string" || !rel.trim()) return Response.json({ error: "path 必填" }, { status: 400 });
    const full = safeInsideBase(base, rel);
    if (!full) return Response.json({ error: "路径越界（包含 .. 穿越或 symlink 逃逸），拒绝" }, { status: 400 });
    return { ws, dir, base, full };
  };
  const badText = (p: string) => Response.json({ error: `${basename(p)} 不是可编辑文本类型（允许：${TEXT_EXTS.join(" ")}）` }, { status: 400 });

  // 移入回收目录：rename 优先（旧 fd 在 trash 路径继续有效，风险表 #4），跨卷 EXDEV 用 cpSync+rmSync 兜底（对齐 DELETE /skills）
  const moveToTrash = (src: string, stem: string): string => {
    const trash = nextStampedDir(agentTrashRoot(), stem);
    try { renameSync(src, trash); }
    catch (err: any) {
      if (err?.code === "EXDEV") { cpSync(src, trash, { recursive: true }); rmSync(src, { recursive: true, force: true }); }
      else throw err;
    }
    return trash;
  };

  return {
    // 列表不依赖 workspace.json（手工 mkdir 的裸目录也收录，自标 hasConfig:false）——对齐 listWorkspaces 的 agents 收录语义
    "GET /agents/workspaces": () => Response.json({ current: d.currentWorkspace(), list: listAgentWorkspaces() }),

    "POST /agents/workspaces/create": async (req) => {
      try {
        const { name, description, skills } = await req.json();
        const n = String(name ?? "");
        if (!n || !/^[a-zA-Z0-9][\w.-]*$/.test(n)) return Response.json({ error: "工作区名必填，且只能含字母数字 . - _（复用 /projects/create 正则）" }, { status: 400 });
        // projects/agents 同名 409：workspaceConfigFile() 先查 projects 后查 agents，重名会歧义（风险表 #8）
        if (existsSync(join(WF_ROOT, "projects", n))) return Response.json({ error: `项目 ${n} 已存在（projects/agents 不允许同名）` }, { status: 409 });
        if (agentWsExists(n)) return Response.json({ error: `工作区 ${n} 已存在` }, { status: 409 });
        const dir = agentWsRoot(n);
        // skills all-or-nothing：先全量校验再动手，任一不存在整单 400、一个字节都不落盘
        const shared = join(WF_ROOT, "_shared", "skills");
        const wantSkills = Array.isArray(skills) ? skills.map(String).filter(Boolean) : [];
        for (const s of wantSkills) {
          if (!existsSync(join(shared, s)) && !existsSync(join(dir, "skills", s))) {
            return Response.json({ error: `技能 ${s} 不存在（_shared/skills 与本工作区 skills/ 都没有），未创建` }, { status: 400 });
          }
        }
        for (const sub of ["scripts", "prompts", "skills"]) mkdirSync(join(dir, sub), { recursive: true });
        const cfgFile = join(dir, "workspace.json");
        const cfg = {
          name: n, kind: "agent", mcp: [] as unknown[], skills: { disabled: [] as string[] },
          memory: { enabled: false, scope: "" },
          ...(typeof description === "string" && description ? { description } : {}),
        };
        const tmp = cfgFile + ".tmp"; // tmp+rename 原子写：写中途 kill 不留半截 workspace.json（风险表 #5，复刻 mcp-config atomicWrite）
        writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n");
        renameSync(tmp, cfgFile);
        for (const s of wantSkills) {
          const from = existsSync(join(shared, s)) ? join(shared, s) : join(dir, "skills", s);
          symlinkSync(from, join(dir, "skills", s));
        }
        // 不自动切换当前工作区（UI 提供「切换过去」走既有 POST /workspaces/select）
        auditHere("agents-ws.create", n, `dir:${dir}${wantSkills.length ? ` skills:${wantSkills.join(",")}` : ""}`);
        return Response.json({ ok: true, name: n, dir, created: true });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },

    "DELETE /agents/workspaces": async (req) => {
      try {
        const { name, confirm, force } = await req.json();
        if (confirm !== true) return Response.json({ error: "confirm:true 必填" }, { status: 400 });
        const n = String(name ?? "");
        // 拒删 agents 根与 . 开头名（隐藏条目不是工作区；路径拼装前先按名字形状拦一道）
        if (!n || n.startsWith(".") || n.includes("/") || n.includes("\\") || pathResolve(agentWsRoot(n)) === pathResolve(join(WF_ROOT, "agents"))) {
          return Response.json({ error: "工作区名非法" }, { status: 400 });
        }
        if (!agentWsExists(n)) return Response.json({ error: `工作区 ${n} 不存在` }, { status: 400 });
        const isCurrent = n === d.currentWorkspace();
        const busy = d.streamingSessions();
        // 默认 409：当前工作区还有流式会话时强删会打断任务；force 是人工拍板的旁路（前端逐字输入工作区名后携带）
        if (isCurrent && busy.length > 0 && !force) {
          return Response.json({ error: `当前工作区存在 ${busy.length} 个流式会话，删除请先切走或带 force:true`, busy }, { status: 409 });
        }
        const snap = snapshotAgentWs(n); // 先快照再动手，不可跳过（回收目录被清理后仍有一份独立快照，风险表 #2/#3）
        const trash = moveToTrash(agentWsRoot(n), n);
        d.reloadSessions();
        if (isCurrent) { // 逐行对齐 /projects/delete：切到剩余第一个 + WS_CURRENT_FILE 落盘 + 再重建
          const rest = listWorkspaces().filter((w) => w.name !== n);
          d.setCurrentWorkspace(rest[0]?.name ?? "");
          writeFileSync(WS_CURRENT_FILE, d.currentWorkspace() + "\n");
          d.reloadSessions();
        }
        auditHere("agents-ws.delete", n, `snapshot:${snap.dir} 回收:${trash}${force && busy.length ? ` force(流式 ${busy.length})` : ""}`);
        return Response.json({ ok: true, trash });
      } catch (e: any) { return Response.json({ error: `删除失败：${e.message}` }, { status: 500 }); }
    },

    // ---------- 文件管理（dir ∈ scripts|prompts，平铺一层） ----------
    "GET /agents/files": (req) => {
      const q = new URL(req.url).searchParams;
      const pre = precheck(q.get("ws"), q.get("dir"));
      if (pre instanceof Response) return pre;
      const { ws, dir, base } = pre;
      const files: { name: string; size: number; mtimeMs: number; binary: boolean }[] = [];
      if (existsSync(base)) {
        let list: { name: string; isFile(): boolean }[];
        try { list = readdirSync(base, { withFileTypes: true }); } catch { list = []; }
        for (const e of list) {
          if (e.name.startsWith(".")) continue;
          try {
            const st = statSync(join(base, e.name));
            // 子目录也列出但置灰（binary:true = 前端不提供编辑入口）；大小只对普通文件有意义。
            // binary 判定与读路径同款：扩展名白名单 + 前 8KB NUL 嗅探——列表置灰的一定读不开，不会出现「可点开但拒读」的 UX 分歧
            let binary = !e.isFile() || !isTextFile(e.name);
            if (!binary) {
              try { binary = headHasNul(readFileHead(join(base, e.name), 8192)); }
              catch { binary = true; } // 不可读（权限/坏链接目标）按置灰
            }
            files.push({ name: e.name, size: e.isFile() ? st.size : 0, mtimeMs: st.mtimeMs, binary });
          } catch { /* 坏链接等：跳过不进列表 */ }
        }
      }
      files.sort((a, b) => a.name.localeCompare(b.name));
      return Response.json({ ws, dir, files });
    },

    "GET /agents/files/read": (req) => {
      const q = new URL(req.url).searchParams;
      const pre = precheck(q.get("ws"), q.get("dir"), q.get("path"));
      if (pre instanceof Response) return pre;
      const { full } = pre;
      if (!full) return Response.json({ error: "path 必填" }, { status: 400 });
      let st;
      try { st = statSync(full); } catch { return Response.json({ error: `文件不存在：${q.get("path")}` }, { status: 404 }); }
      if (!st.isFile()) return Response.json({ error: "不是普通文件" }, { status: 400 });
      if (!isTextFile(basename(full))) return badText(full);
      // stat 先查大小：超限只读头部截断返回（risk #7）；二进制按前 8KB NUL 嗅探拒读
      const truncated = st.size > READ_LIMIT;
      const buf = truncated ? readFileHead(full) : readFileSync(full);
      if (headHasNul(buf)) return Response.json({ error: `${basename(full)} 是二进制文件（含 NUL 字节），不可读` }, { status: 400 });
      const content = buf.toString("utf8");
      return Response.json({
        path: q.get("path"), ws: pre.ws, dir: pre.dir,
        content, hash: contentHash(content), truncated,
        // truncated 时 total 用文件字节数（尾部未读）；正常时为字符数（对齐 GET /knowledge/file 语义）
        total: truncated ? st.size : content.length,
      });
    },

    "PUT /agents/files": async (req) => {
      try {
        const { ws, dir, path, content, hash } = await req.json();
        const pre = precheck(ws, dir, path);
        if (pre instanceof Response) return pre;
        const { full, ws: w, dir: dd } = pre;
        if (typeof content !== "string") return Response.json({ error: "content 必填（字符串）" }, { status: 400 });
        if (Buffer.byteLength(content, "utf8") > WRITE_LIMIT) return Response.json({ error: `超过写上限（${WRITE_LIMIT} 字节），请拆分或线下维护` }, { status: 400 });
        if (typeof full !== "string") return Response.json({ error: "path 必填" }, { status: 400 });
        if (!isTextFile(basename(full))) return badText(full);
        const st = (() => { try { return lstatSync(full); } catch { return null; } })();
        if (st?.isDirectory()) return Response.json({ error: `${path} 是目录，不能按文件写入` }, { status: 400 });
        const exists = Boolean(st);
        // 冲突检测复刻 PUT /knowledge/index：带 hash=编辑语义（打开时指纹 ≠ 磁盘现值 → 409，带回现文与差异概要）；
        // 无 hash=新建语义（目标已存在 → 400，绝不静默覆盖）
        if (exists) {
          const cur = readFileSync(full, "utf8");
          if (typeof hash !== "string" || !hash) return Response.json({ error: `${path} 已存在；编辑请携带读取时返回的 hash，或先 DELETE 再新建` }, { status: 400 });
          const curHash = contentHash(cur);
          if (hash !== curHash) return Response.json({ error: "文件已被其他修改更新，请重新加载后再保存", currentHash: curHash, current: cur, diff: diffSummary(cur, content) }, { status: 409 });
        }
        mkdirSync(dirname(full), { recursive: true });
        const tmp = full + ".tmp"; // tmp+rename 原子写（风险表 #5）
        writeFileSync(tmp, content);
        renameSync(tmp, full);
        auditHere("agents-ws.file.write", `${w}/${dd}/${path}`, `${exists ? "edit" : "create"} bytes:${Buffer.byteLength(content, "utf8")}`);
        return Response.json({ ok: true, hash: contentHash(content), created: !exists });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },

    "DELETE /agents/files": async (req) => {
      try {
        const { ws, dir, path, confirm } = await req.json();
        if (confirm !== true) return Response.json({ error: "confirm:true 必填" }, { status: 400 });
        const pre = precheck(ws, dir, path);
        if (pre instanceof Response) return pre;
        const { full, ws: w, dir: dd } = pre;
        if (typeof full !== "string") return Response.json({ error: "path 必填" }, { status: 400 });
        let st;
        try { st = lstatSync(full); } catch { return Response.json({ error: `文件不存在：${path}` }, { status: 404 }); }
        // 单文件删除（软链接条目移链接本身，目标不受影响——对齐 DELETE /skills 语义）；目录删除走工作区级
        if (!st.isFile() && !st.isSymbolicLink()) return Response.json({ error: "仅支持单文件删除（目录请整工作区处理）" }, { status: 400 });
        const trash = moveToTrash(full, basename(full));
        auditHere("agents-ws.file.delete", `${w}/${dd}/${path}`, `回收:${trash}`);
        return Response.json({ ok: true, trash });
      } catch (e: any) { return Response.json({ error: `删除失败：${e.message}` }, { status: 500 }); }
    },

    // ---------- 备份（阶段 3：独立快照不扩 sync-bootstrap；append-only 结构上不可能写反） ----------
    // 工作区名形状校验同 DELETE 前置（拒 agents 根/. 开头/带分隔符），拼路径前先按名字形状拦一道
    "POST /agents/workspaces/backup": async (req) => {
      try {
        const { name } = await req.json();
        const n = String(name ?? "");
        if (!n || n.startsWith(".") || n.includes("/") || n.includes("\\")) return Response.json({ error: "工作区名非法" }, { status: 400 });
        if (!agentWsExists(n)) return Response.json({ error: `工作区 ${n} 不存在` }, { status: 404 });
        const b = createBackup(n); // stamp 目录 + 排除 .DS_Store/*.log（复用阶段 1 快照实现）
        const pruned = pruneBackups(n); // 保留策略每工作区 20 份，手工与自动同一条 retention
        auditHere("agents-ws.backup", n, `snapshot:${b.dir} files:${b.files} bytes:${b.bytes} pruned:${pruned.length}`);
        return Response.json({ ok: true, backup: b.dir, files: b.files, bytes: b.bytes });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },

    "GET /agents/workspaces/backups": (req) => {
      const n = new URL(req.url).searchParams.get("name") ?? "";
      if (!n || n.startsWith(".") || n.includes("/") || n.includes("\\")) return Response.json({ error: "name 必填，且只能是单层工作区名" }, { status: 400 });
      return Response.json({ list: listBackups(n) }); // 新→旧；无备份返回空数组（不算错）
    },

    "POST /agents/workspaces/restore": async (req) => {
      try {
        const { name, backup, confirm } = await req.json();
        if (confirm !== true) return Response.json({ error: "confirm:true 必填" }, { status: 400 });
        const n = String(name ?? "");
        if (!n || n.startsWith(".") || n.includes("/") || n.includes("\\")) return Response.json({ error: "工作区名非法" }, { status: 400 });
        if (!agentWsExists(n)) return Response.json({ error: `工作区 ${n} 不存在` }, { status: 404 });
        // 当前工作区 409：restore 会整目录替换运行时，正被使用的会话/打开文件必须先切走（风险表 #4）
        if (n === d.currentWorkspace()) return Response.json({ error: `工作区 ${n} 是当前工作区，请先切换到其他工作区再 restore` }, { status: 409 });
        if (typeof backup !== "string" || !backup) return Response.json({ error: "backup 必填（GET /agents/workspaces/backups 返回的 dir 或其 basename）" }, { status: 400 });
        // 越界 409 / 不存在 404：双防线判定在 core（restoreBackup 内部还会复验，路由层先给准确错误码）
        const dir = resolveBackupEntry(backup);
        if (!dir) return Response.json({ error: `备份 ${backup} 越界（必须落在备份根内）` }, { status: 409 });
        if (!existsSync(dir)) return Response.json({ error: `备份 ${backup} 不存在` }, { status: 404 });
        const r = restoreBackup(n, backup); // 覆盖前强制 preRestore 快照，无 force 旁路（失败向上抛则什么都不动）
        auditHere("agents-ws.restore", n, `backup:${backup} preRestore:${r.preRestoreSnapshot} files:${r.files}`);
        return Response.json({ ok: true, restored: n, preRestoreSnapshot: r.preRestoreSnapshot });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 409 }); }
    },
  };
};
