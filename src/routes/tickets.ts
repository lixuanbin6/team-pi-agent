// tickets.ts — P0-b 写路由·工单/会话/队列域（conversations×4/trash-restore/queue×2/pin/worktree×2/meta/tickets/advance/stop）
// 纯移动自 kernel.ts routes 表；agent 状态与 kernel 函数（advance/runRole/autoPair/setTicketMeta…）经 deps 注入，不 import kernel
import { mkdirSync, renameSync, existsSync, readFileSync, writeFileSync, realpathSync, symlinkSync } from "node:fs";
import { join, resolve as pathResolve } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { WF_ROOT, HIST_DIR, PI_SESSION_DIR, projectConfigFile } from "../core/paths";
import { readHistFile, histFile, maxSeqInDir, curSeq, setActiveSeq, deleteActiveSeq, writeHist } from "../core/history";
import { loadState, saveState, upsert, pinWorktree } from "../core/tickets";
import type { RouteTable } from "./types";

export interface TicketDeps {
  sessions: Map<string, AgentSession>;
  busyTickets: Set<string>;
  lastReplyOf: Map<string, string>;
  lastErrorOf: Map<string, string>;
  pendingQueue: (key: string) => { id: string; text: string; image?: string }[];
  watchStop: (key: string) => void;
  disposeSession: (key: string) => void;
  advance: (id: string, to: any, confirm?: boolean) => Promise<any>;
  runRole: (ticketId: string, roleName: string, opts?: any) => Promise<any>;
  autoPairRelated: (serial: string) => Promise<string[]>;
  emit: (event: object) => void;
  setTicketMeta: (id: string, patch: { sprint?: string; alias?: string; archived?: boolean; planStart?: string; planEnd?: string; yxStatus?: string }) => unknown;
  currentWorkspace: () => string;
  workspaceFile: () => string;
  repairTicket?: (id: string) => Promise<{ ok: boolean; attempts: number; message: string }>;
}

export const ticketsRoutes = (d: TicketDeps): RouteTable => ({
    "POST /conversations/new": async (req) => {
      const { id, role } = await req.json();
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      // ponytail: 空线复用——最新历史线没有消息时直接返回它，防看板点「对话」/连点新对话堆一排空会话
      const latest = maxSeqInDir(key);
      if (latest >= 1) {
        try {
          if (!(readHistFile(histFile(key, latest)).msgs ?? []).length) { setActiveSeq(key, latest); return Response.json({ ok: true, seq: latest, reused: true }); }
        } catch { /* 文件坏了走正常新建 */ }
      }
      const next = maxSeqInDir(key) + 1;
      setActiveSeq(key, next);
      writeHist(key, next, { msgs: [] });
      // 运行中的会话切到新线不打断：内核侧 agent 继续跑，只是 UI 视图换线
      const sess = d.sessions.get(key);
      if (sess && !sess.agent.state.isStreaming) { sess.dispose(); d.sessions.delete(key); d.lastReplyOf.delete(key); d.lastErrorOf.delete(key); }
      return Response.json({ ok: true, seq: next });
    },
    "DELETE /conversations": async (req) => {
      const { id, role, seq } = await req.json();
      if (!id || !role || !seq) return Response.json({ error: "id、role、seq 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      const file = histFile(key, Number(seq));
      if (!existsSync(file)) return Response.json({ error: "会话不存在" }, { status: 404 });
      const nativeFile = readHistFile(file).sessionFile;
      if (curSeq(key) === Number(seq)) {
        deleteActiveSeq(key);
        d.disposeSession(key);
      }
      // ponytail: rename 进回收站（同盘原子），误删可从 /trash 恢复；不自动清理，真满了再说
      const trashDir = join(HIST_DIR, "trash");
      mkdirSync(trashDir, { recursive: true });
      const stamp = Date.now();
      const base = `${id}__${role}__${seq}`;
      renameSync(file, join(trashDir, `${base}.${stamp}.json`));
      if (nativeFile && pathResolve(nativeFile).startsWith(`${pathResolve(PI_SESSION_DIR)}/`) && existsSync(nativeFile)) {
        renameSync(nativeFile, join(trashDir, `${base}.${stamp}.jsonl`));
      }
      return Response.json({ ok: true });
    },
    "POST /conversations/select": async (req) => {
      const { id, role, seq } = await req.json();
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      if (!existsSync(histFile(key, seq))) return Response.json({ error: "会话不存在" }, { status: 404 });
      setActiveSeq(key, seq);
      // 运行中的会话切走不打断（并行多对话核心语义）：内核侧 agent 继续跑，切回时 /history streaming 恢复
      // 仅同 key 且未在跑的旧会话才销毁
      const sess = d.sessions.get(key);
      if (sess && !sess.agent.state.isStreaming) { sess.dispose(); d.sessions.delete(key); d.lastReplyOf.delete(key); d.lastErrorOf.delete(key); }
      return Response.json({ ok: true, seq });
    },
    "POST /conversations/rename": async (req) => {
      const { id, role, seq, title } = await req.json();
      if (!id || !role || !seq || !String(title ?? "").trim()) return Response.json({ error: "id、role、seq、title 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      const file = histFile(key, Number(seq));
      if (!existsSync(file)) return Response.json({ error: "会话不存在" }, { status: 404 });
      const hf = readHistFile(file);
      hf.title = String(title).trim().slice(0, 60);
      writeFileSync(file, JSON.stringify(hf, null, 2));
      return Response.json({ ok: true, title: hf.title });
    },
    "POST /trash/restore": async (req) => {
      const { file } = await req.json();
      const dir = join(HIST_DIR, "trash");
      const src = join(dir, file);
      if (!file || !existsSync(src)) return Response.json({ error: "回收站无此文件" }, { status: 404 });
      // 0 条空线不恢复（恢复只会制造幽灵条目）
      try { if ((readHistFile(src).msgs ?? []).length === 0) return Response.json({ error: "空会话无需恢复" }, { status: 400 }); } catch {}
      const base = file.replace(/\.\d+\.json$/, "");
      const jsonlSrc = src.replace(/\.json$/, ".jsonl");
      // 会话已存在同名 → seq 递增避让
      const m = /^(.*)__([a-z]+)__(\d+)$/i.exec(base);
      const id = m?.[1] ?? base, role = m?.[2] ?? "";
      let seq = maxSeqInDir(`${id}:${role}`) + 1;
      const destHist = histFile(`${id}:${role}`, seq);
      renameSync(src, destHist);
      if (existsSync(jsonlSrc)) renameSync(jsonlSrc, join(PI_SESSION_DIR, `${base}__s${seq}.jsonl`));
      // 更新恢复后的 sessionFile 指向
      const hf = readHistFile(destHist);
      if (hf.sessionFile) { hf.sessionFile = join(PI_SESSION_DIR, `${base}__s${seq}.jsonl`); writeHist(`${id}:${role}`, seq, hf); }
      return Response.json({ ok: true, id, role, seq });
    },
    "POST /queue/move": async (req) => {
      const { id, role, msgId } = await req.json();
      const q = d.pendingQueue(`${id}:${role}`);
      const i = q.findIndex((x) => x.id === msgId);
      if (i > 0) { const [m] = q.splice(i, 1); q.unshift(m); }
      return Response.json({ ok: true });
    },
    "DELETE /queue": async (req) => {
      const { id, role, msgId } = await req.json();
      const q = d.pendingQueue(`${id}:${role}`);
      const i = q.findIndex((x) => x.id === msgId);
      if (i >= 0) q.splice(i, 1);
      return Response.json({ ok: true });
    },
    "POST /pin": async (req) => {
      const { id, worktree, project } = await req.json();
      const exist = loadState().tickets[id];
      if (exist && (exist.project ?? d.currentWorkspace()) !== (project ?? d.currentWorkspace())) {
        return Response.json({ error: `工单 ${id} 已属于项目 ${exist.project ?? d.currentWorkspace()}。同一需求在另一项目请用该端自己的云效子任务号建票（如前端 4088），再用「关联工单」互相绑定` }, { status: 409 });
      }
      // 不传 worktree 时：项目配置的 path（本机已有目录）→ 项目 repo，逐级兜底——建单只需填工单号
      const pname = project ?? d.currentWorkspace();
      let cfgPath: string | undefined;
      try { cfgPath = JSON.parse(readFileSync(projectConfigFile(pname), "utf8"))?.path; } catch {}
      const wt = worktree || cfgPath || join(WF_ROOT, "projects", pname, "repo");
      if (!existsSync(pathResolve(wt))) return Response.json({ error: `worktree 路径不存在：${wt}` }, { status: 400 });
      const pinned = pinWorktree(id, wt, project);
      if (/^HLKCRM-\d+$/.test(id)) d.autoPairRelated(id).then((paired) => { if (paired.length) d.emit({ type: "yunxiao-draft", pending: false }); }).catch(() => {});
      // F1：建单即自动触发 picked 分析（异步跑，不阻塞建单响应；已有产物或 busy 则跳过）
      if (!d.busyTickets.has(id) && !loadState().tickets[id]?.artifacts?.picked) {
        // picked 配置在 workflow.json 有 role=analyst，但 /pin 阶段 stage 尚是 picked，直接以 analyst 召唤
        (async () => {
          try {
            await d.runRole(id, "analyst");
            const session = d.sessions.get(`${id}:analyst`);
            if (session) await session.prompt(`分析云效需求 ${id}：用 yunxiao_call 查询工单内容与 PRD，结合代码现状产出后端设计要点（写入回复）。`);
          } catch (e: any) { d.emit({ key: `${id}:analyst`, type: "error", message: `自动分析失败: ${e.message}` }); }
        })();
      }
      return Response.json(pinned);
    },
    // 一键建独立 worktree + feature 分支（并行开发隔离；幂等）
    "POST /worktree": async (req) => {
      const { id } = await req.json();
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      const t = upsert(id);
      if (t.stage === "deployed") return Response.json({ error: "已部署工单不再创建工作区" }, { status: 409 });
      const pname = t.project ?? d.currentWorkspace();
      const repoDir = join(WF_ROOT, "projects", pname, "repo");
      if (!existsSync(join(repoDir, ".git"))) return Response.json({ error: `项目 ${pname} 无 repo（${repoDir}）` }, { status: 400 });
      const wtDir = join(WF_ROOT, "projects", pname, "worktrees", id);
      // ponytail: 分支名对齐团队规范（参照远程 feature/v39_*_lixb）：sprint 存在时 {sprint}_{工单号}_lixb，否则 feature/wip_<工单号>
      const branch = t.sprint ? `feature/${t.sprint}_${id}_lixb` : `feature/wip_${id}`;
      const { execFileSync } = await import("node:child_process");
      const git = (args: string[], check = true): string => {
        try { return execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }); }
        catch (e: any) { if (check) throw new Error(`git ${args[0]} 失败: ${(e.stderr ?? e.message ?? "").slice(0, 200)}`); return ""; }
      };
      // 幂等：已有该工单的 worktree 直接返回（git 会把路径规范化为 /private/...，用 pathResolve 对齐）
      const list = git(["worktree", "list", "--porcelain"], false);
      let wanted = wtDir; try { wanted = realpathSync(wtDir); } catch {}
      if (list.split("\n").some((l) => l.startsWith("worktree ") && (() => { try { return realpathSync(l.slice(9)) === wanted; } catch { return false; } })())) return Response.json(pinWorktree(id, wtDir, pname));
      // 幂等：分支已存在（上次删了目录没删分支）→ 复用，否则新建
      const hasBranch = git(["branch", "--list", branch], false).trim();
      if (!hasBranch) {
        const wsCfg = (() => { try { return JSON.parse(readFileSync(d.workspaceFile(), "utf8")); } catch { return {}; } })();
        const base = wsCfg.worktreeBaseBranch ?? "main";
        git(["fetch", "origin", base], false);
        const hasRemote = git(["branch", "--list", "-r", `origin/${base}`], false).trim();
        git(hasRemote ? ["worktree", "add", "-b", branch, wtDir, `origin/${base}`] : ["worktree", "add", "-b", branch, wtDir]);
      } else {
        let r = git(["worktree", "add", wtDir, branch], false);
        if (!existsSync(wtDir)) { git(["worktree", "prune"]); r = git(["worktree", "add", wtDir, branch]); }
      }
      if (!existsSync(wtDir)) return Response.json({ error: "worktree 创建失败（见 kernel 日志）" }, { status: 500 });
      // codegraph 共享主索引：symlink 主 repo 的 .codegraph（只读查询够用，agent 不重建索引）
      const mainGraph = join(repoDir, ".codegraph");
      if (existsSync(mainGraph)) { try { symlinkSync(mainGraph, join(wtDir, ".codegraph"), "dir"); } catch {} }
      return Response.json({ ...pinWorktree(id, wtDir, pname), branch });
    },
    // 清理 worktree（MR 合并后）：remove 目录 + 删分支，confirm 防误触
    "POST /worktree/cleanup": async (req) => {
      const { id, confirm } = await req.json();
      if (!confirm) return Response.json({ error: "清理 worktree 需 confirm:true" }, { status: 400 });
      const t = loadState().tickets[id];
      if (!t?.worktree) return Response.json({ error: `工单 ${id} 未钉 worktree` }, { status: 404 });
      const pname = t.project ?? d.currentWorkspace();
      const repoDir = join(WF_ROOT, "projects", pname, "repo");
      if (d.busyTickets.has(id)) return Response.json({ error: `工单 ${id} 阶段执行中` }, { status: 409 });
      const { execFileSync } = await import("node:child_process");
      try {
        execFileSync("git", ["worktree", "remove", t.worktree, "--force"], { cwd: repoDir, encoding: "utf8" });
        const branch = execFileSync("git", ["branch", "--show-current"], { cwd: t.worktree, encoding: "utf8" }).trim();
        if (branch) { try { execFileSync("git", ["branch", "-D", branch], { cwd: repoDir, encoding: "utf8" }); } catch {} }
      } catch (e: any) { return Response.json({ error: `清理失败: ${(e.stderr ?? e.message ?? "").slice(0, 200)}` }, { status: 500 }); }
      const s = loadState(); s.tickets[id]!.worktree = undefined; saveState(s);
      d.sessions.get(`${id}:developer`)?.dispose(); d.sessions.delete(`${id}:developer`);
      return Response.json({ ok: true });
    },
    "POST /meta": async (req) => {
      const { id, sprint, alias, related, archived, planStart, planEnd, yxStatus } = await req.json();
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      // ponytail: related 传数组=全量替换（[] 即解除关联）；undefined=不改
      if (Array.isArray(related)) {
        const s = loadState();
        const t = s.tickets[id];
        if (!t) return Response.json({ error: `未知工单 ${id}` }, { status: 404 });
        t.related = related.map(String).filter((x: string) => s.tickets[x] && x !== id);
        t.updatedAt = new Date().toISOString();
        saveState(s);
        return Response.json(t);
      }
      return Response.json(d.setTicketMeta(id, { sprint, alias, archived, planStart, planEnd, yxStatus }));
    },
    // 移除工单：只摘出状态机；历史/产物留盘（防误删，真要清再说）
    "DELETE /tickets": async (req) => {
      const { id } = await req.json();
      if (!id) return Response.json({ error: "id 必填" }, { status: 400 });
      if (d.busyTickets.has(id)) return Response.json({ error: `工单 ${id} 阶段执行中，禁止移除` }, { status: 409 });
      const s = loadState();
      if (!s.tickets[id]) return Response.json({ error: `未知工单 ${id}` }, { status: 404 });
      delete s.tickets[id]; saveState(s);
      for (const [key, sess] of d.sessions) if (key.split(":")[0] === id) { sess.dispose(); d.sessions.delete(key); }
      return Response.json({ ok: true });
    },
    "POST /advance": async (req) => {
      const { id, to, confirm } = await req.json();
      try { return Response.json(await d.advance(id, to, confirm)); }
      catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    // v7-F7 一键回修
    "POST /repair": async (req) => {
      const { id } = await req.json();
      if (!d.repairTicket) return Response.json({ error: "repairTicket 未注入" }, { status: 500 });
      try { return Response.json(await d.repairTicket(id)); }
      catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    // v7-O2 单文件 diff（只读 git diff -- path；path 由 execFileSync 传参不经 shell）
    "GET /worktree/diff": (req) => {
      const u = new URL(req.url);
      const id = u.searchParams.get("id") ?? "";
      const path = u.searchParams.get("path") ?? "";
      if (!id || !path || path.includes("..") || path.startsWith("/")) return Response.json({ error: "id 与相对 path 必填，禁止越界" }, { status: 400 });
      const t = loadState().tickets[id];
      if (!t?.worktree || !existsSync(t.worktree)) return Response.json({ error: "工单未钉 worktree" }, { status: 400 });
      try {
        const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
        const diff = execFileSync("git", ["diff", "--", path], { cwd: t.worktree, encoding: "utf8", timeout: 10_000, maxBuffer: 512 * 1024 });
        return Response.json({ path, diff });
      } catch (e: any) { return Response.json({ error: String(e.message ?? e).slice(0, 200) }, { status: 400 }); }
    },
    "POST /stop": async (req) => {
      const { id, role } = await req.json();
      if (!id || !role) return Response.json({ error: "id 和 role 必填" }, { status: 400 });
      const key = `${id}:${role}`;
      const session = d.sessions.get(key);
      if (!session) return Response.json({ error: "无活跃会话" }, { status: 404 });
      d.watchStop(key);
      if (!session.agent.state.isStreaming) return Response.json({ ok: true, stopped: false });
      // ponytail: abort 等 idle 可能永等（provider 连接挂死不回包也不断开）——5s 竞速，超时强杀会话兜底
      const aborted = Promise.race([
        session.abort().then(() => true),
        new Promise<false>((r) => setTimeout(() => r(false), 5_000)),
      ]).then((ok) => { if (!ok) d.disposeSession(key); return ok; });
      await aborted;
      return Response.json({ ok: true, stopped: true });
    },
});
