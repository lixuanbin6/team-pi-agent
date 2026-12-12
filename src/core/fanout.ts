// fanout.ts — 复杂任务拆独立子工单并发执行（D8：不引 DAG 引擎）
// 形态：1 父 + N 互不依赖的子工单；隔离=独立 worktree（写角色）/共享 repo（只读角色）；
// 并发=同时发起，实际并行度由 withAgentSlot / AGENT_MAX_CONCURRENT 排队。
// 不做：子任务间依赖边、条件分支、可视化编排。
import { loadState, saveState, upsert, pinWorktree, type Ticket } from "./tickets";
import { ensureWorktree } from "./worktree";
import { appendHist } from "./history";
import { emit } from "./bus";
import { ROLES, getWorkflowFor, resolveStage, projectTypeOf, type Stage } from "./workflow";
import { normalizeConsumers } from "../contract";
import { getCurrentWorkspace } from "./workspace";
import {
  runRole, sessions, withAgentSlot, watchTouch, ekey, busyList, agentsSnapshot,
  lastReplyOf, lastErrorOf, maybeCompactBeforeSend, memoryReinjectPrefix,
} from "./agent";
import { WF_ROOT } from "./paths";
import { join } from "node:path";

export interface FanoutItem { id?: string; alias?: string; prompt: string; role?: string; project?: string; consumers?: string[] | string } // project=所属端（可选，逐票覆盖 opts.project）；consumers=消费端（可选，契约 consumers 同源命名，小写项目名/短别名）
export interface FanoutOpts {
  parent?: string;   // 可选父工单（分组/汇聚视图）；__global__ 拒绝
  role?: string;     // 默认 explorer（只读，全阶段可用）
  run?: boolean;     // 默认 false：只建票+关联，不发起模型回合
  project?: string;  // 默认父工单 project 或当前工作区
  items: FanoutItem[];
}
export interface FanoutChild { id: string; role: string; started: boolean; worktree?: string; error?: string }
export interface FanoutResult { parent?: Ticket; children: FanoutChild[]; slots: ReturnType<typeof agentsSnapshot> }

const MAX_ITEMS = 12;

function linkRelated(a: string, b: string) {
  const s = loadState();
  const ta = s.tickets[a]; const tb = s.tickets[b];
  if (!ta || !tb) return;
  ta.related = [...new Set([...(ta.related ?? []), b])];
  tb.related = [...new Set([...(tb.related ?? []), a])];
  ta.updatedAt = tb.updatedAt = new Date().toISOString();
  saveState(s);
}

// 发起一轮（fire-and-forget）：runRole 建会话（门控在此抛错），prompt 进并发闸排队
// 与 channels.runTask 同构；不 await 生成完成——fanout 要同时把 N 条都塞进队列
async function launchOne(id: string, role: string, prompt: string, parent?: string, siblings: string[] = []): Promise<void> {
  await runRole(id, role);
  const key = `${id}:${role}`;
  const session = sessions.get(key);
  if (!session) throw new Error(`会话 ${key} 未建立`);
  if (session.agent.state.isStreaming) await session.waitForIdle().catch(() => {});
  const ident = `【并行子任务】工单 ${id}${parent ? `（父任务 ${parent}${siblings.length ? `，兄弟：${siblings.join("、")}` : ""}）` : ""}。只处理本子任务；其他工单号/文件与本任务无关，不要读写。`;
  const memReinject = await memoryReinjectPrefix(key); // G4：续会话/压缩后补注记忆（非 dirty 返回空串）
  appendHist(key, "user", `${ident}\n\n${prompt}`);
  await maybeCompactBeforeSend(key, session); // 发送前 kernel 轨压缩检查（fanout 子任务复用长寿命会话）
  withAgentSlot(session.agent.state.model.provider, () => {
    watchTouch(key); // 获槽重置看门狗（排队时间不计入僵死）
    return session.prompt(`${memReinject}${ident}\n\n${prompt}`).catch((e: any) => {
      const msg = e?.message ?? "fanout prompt failed";
      lastErrorOf.set(key, msg);
      emit({ key: ekey(key), type: "error", message: msg });
    });
  }, key).then(async () => { try { await session.waitForIdle(); } catch {} });
}

export async function fanout(opts: FanoutOpts): Promise<FanoutResult> {
  const items = opts.items ?? [];
  if (!Array.isArray(items) || !items.length) throw new Error("items 不能为空（1-12 条）");
  if (items.length > MAX_ITEMS) throw new Error(`items 最多 ${MAX_ITEMS} 条（实际 ${items.length}）——更多请分批`);
  for (const [i, it] of items.entries()) {
    if (!it?.prompt?.trim()) throw new Error(`items[${i}].prompt 必填`);
  }
  const role = opts.role ?? "explorer";
  if (!ROLES[role]) throw new Error(`未知角色 ${role}（roles.json）`);
  const run = opts.run ?? false;
  if (opts.parent === "__global__" || opts.parent?.startsWith("wecom:")) throw new Error("parent 不能是全局/频道会话");

  // 建父票（可选）
  let parentTicket: Ticket | undefined;
  if (opts.parent) {
    upsert(opts.parent);
    const s = loadState();
    parentTicket = s.tickets[opts.parent]!;
    if (opts.project) parentTicket.project = opts.project;
    parentTicket.updatedAt = new Date().toISOString();
    saveState(s);
  }
  const project = opts.project ?? parentTicket?.project ?? getCurrentWorkspace();

  // 串行建子票（state.json 原子写，别并发 load-modify-save）
  const planned: { id: string; role: string; prompt: string; alias?: string }[] = [];
  const stamp = Date.now().toString(36);
  for (const [i, it] of items.entries()) {
    const id = it.id?.trim() || `fan-${stamp}-${i + 1}`;
    if (id === opts.parent) throw new Error(`items[${i}].id 与 parent 相同`);
    upsert(id);
    const s = loadState();
    const t = s.tickets[id]!;
    t.project = it.project?.trim() || project; // 所属端：逐票可选覆盖，缺省沿用父票/当前工作区（旧 items 无字段行为不变）
    const cons = normalizeConsumers(it.consumers); // 消费端：可选结构化字段，给不出有效值不落盘（向后兼容）
    if (cons) t.consumers = cons;
    t.fanParent = opts.parent;
    t.fanRole = it.role ?? role;
    t.alias = it.alias?.trim() || t.alias || id;
    t.updatedAt = new Date().toISOString();
    saveState(s);
    planned.push({ id, role: t.fanRole!, prompt: it.prompt.trim(), alias: t.alias });
    if (opts.parent) linkRelated(opts.parent, id);
  }

  // 写角色必须独立 worktree（并行保护）；只读角色共享 repo 不建（省 git 操作）
  const children: FanoutChild[] = [];
  for (const p of planned) {
    const r = ROLES[p.role];
    if (!r) { children.push({ id: p.id, role: p.role, started: false, error: `未知角色 ${p.role}` }); continue; }
    let worktree: string | undefined;
    const st = loadState().tickets[p.id]!;
    if (run && !r.readOnly) {
      try { worktree = ensureWorktree(p.id, project).worktree; }
      catch (e: any) { children.push({ id: p.id, role: p.role, started: false, error: e.message }); continue; }
      // 阶段门控预检（runRole 也会拦，这里提前给可读错误）——绑定关系按分流后角色判（risk/light/frontend 覆盖节同源）；
      // TODO-v6.2 #1：已知项目走项目级覆盖（无覆盖文件 = 全局，行为不变）
      const wf = getWorkflowFor(project);
      const boundStage = (Object.keys(wf) as Stage[]).find((k) => resolveStage(undefined, wf[k], st.scale, projectTypeOf(project)).role === p.role);
      if (boundStage && st.stage !== boundStage) {
        children.push({ id: p.id, role: p.role, started: false, worktree, error: `角色 ${p.role} 绑定阶段 ${boundStage}，当前 ${st.stage}——先 advance 或改用只读角色` });
        continue;
      }
    } else {
      // 只读角色 cwd=$worktree 但没钉：钉共享 repo（同 scheduler.runTask），并行保护只拦写角色
      if (run && r.readOnly && !st.worktree) {
        pinWorktree(p.id, join(WF_ROOT, "projects", project, "repo"), project);
      }
      worktree = loadState().tickets[p.id]?.worktree;
    }
    children.push({ id: p.id, role: p.role, started: false, worktree });
  }

  if (run) {
    // 串行 runRole（本地建会话，快）；任一门控失败不影响兄弟（allSettled 语义）
    for (const c of children) {
      if (c.error) continue;
      const p = planned.find((x) => x.id === c.id)!;
      try {
        await launchOne(c.id, c.role, p.prompt, opts.parent, planned.filter((x) => x.id !== c.id).map((x) => x.id));
        c.started = true;
        emit({ type: "fanout-start", parent: opts.parent, id: c.id, role: c.role });
      } catch (e: any) {
        c.error = e.message;
        lastErrorOf.set(`${c.id}:${c.role}`, e.message);
        emit({ type: "fanout-start", parent: opts.parent, id: c.id, role: c.role, error: e.message });
      }
    }
  }

  if (parentTicket) parentTicket = loadState().tickets[parentTicket.id];
  return { parent: parentTicket, children, slots: agentsSnapshot() };
}

export interface FanoutChildStatus {
  id: string; alias?: string; stage: string; role?: string; worktree?: string;
  busy: boolean; streaming: boolean; started: boolean;
  verdict?: string; error?: string; replyHead?: string; updatedAt?: string;
}

export function fanoutStatus(parent: string): {
  parent: Ticket;
  slots: ReturnType<typeof agentsSnapshot>;
  children: FanoutChildStatus[];
  done: number; total: number;
} {
  const s = loadState();
  const p = s.tickets[parent];
  if (!p) throw new Error(`父工单 ${parent} 不存在`);
  const kids = (p.related ?? []).filter((id) => s.tickets[id]?.fanParent === parent);
  const busy = busyList();
  const children = kids.map((id): FanoutChildStatus => {
    const t = s.tickets[id]!;
    const role = t.fanRole ?? "explorer";
    const key = `${id}:${role}`;
    const sess = sessions.get(key);
    const arts = Object.entries(t.artifacts ?? {});
    const lastArt = arts[arts.length - 1]?.[1] as any;
    return {
      id, alias: t.alias, stage: t.stage, role, worktree: t.worktree,
      busy: busy.includes(id),
      streaming: !!sess?.agent.state.isStreaming,
      started: !!(lastReplyOf.get(key) || lastArt || lastErrorOf.get(key)),
      verdict: lastArt?.verdict,
      error: lastErrorOf.get(key),
      replyHead: (lastReplyOf.get(key) ?? lastArt?.reply ?? "").slice(0, 200) || undefined,
      updatedAt: t.updatedAt,
    };
  });
  const done = children.filter((c) => !c.busy && !c.streaming && c.started && !c.error).length;
  return { parent: p, slots: agentsSnapshot(), children, done, total: children.length };
}

export function fanoutList(): Record<string, { parent?: Ticket; children: Ticket[] }> {
  const s = loadState();
  const groups: Record<string, { parent?: Ticket; children: Ticket[] }> = {};
  for (const t of Object.values(s.tickets)) {
    if (!t.fanRole) continue;
    const k = t.fanParent ?? "(无父)";
    (groups[k] ??= { children: [] }).children.push(t);
    if (t.fanParent && s.tickets[t.fanParent]) groups[k].parent = s.tickets[t.fanParent];
  }
  return groups;
}
