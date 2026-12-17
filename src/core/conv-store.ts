// conv-store.ts — v11 独立会话域元数据（convs.json 原子读写；工单层零侵入）
// 消息复用 HIST_DIR（键 c-*:role）；会话不进 state.json——Board/advance/artifacts 全不感知。
// 对齐 Wa-PiAgent：会话是一等公民（Wa 的 session 与工单无涉），元数据与消息分离。
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { HIST_DIR, WF_ROOT } from "./paths";
import { readHistFile } from "./history";

export interface Conv {
  id: string; role: string; title?: string; project?: string; pinned?: boolean; channel?: string; // 企微频道名（频道会话分组）
  chatId?: string; chatKind?: "group" | "single"; // CU-1：会话按聊天维度隔离后，convs 展示区分群聊/私聊
  createdAt: string; updatedAt: string;
}
export const CONVS_FILE = join(WF_ROOT, "convs.json");
export const isConvId = (id: string) => typeof id === "string" && id.startsWith("c-");

const load = (): Record<string, Conv> => {
  if (!existsSync(CONVS_FILE)) return {};
  try { return JSON.parse(readFileSync(CONVS_FILE, "utf8")); } catch { return {}; }
};
const save = (c: Record<string, Conv>) => { const tmp = `${CONVS_FILE}.tmp`; writeFileSync(tmp, JSON.stringify(c, null, 2)); renameSync(tmp, CONVS_FILE); };

export const getConv = (id: string): Conv | undefined => load()[id];

export function createConv(role: string, project?: string): Conv {
  const id = `c-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const now = new Date().toISOString();
  const c = load();
  c[id] = { id, role, ...(project ? { project } : {}), createdAt: now, updatedAt: now };
  save(c);
  return c[id];
}

// 频道会话 upsert（企微消息入口用）：CU-1 后 id 按聊天维度隔离（wecom:{频道}:{chatId}——群聊按群、私聊按人），
// chatId/chatKind 供 UI 区分群聊/私聊；无 chat 的调用（保存频道的占位会话）退回旧 id wecom:{频道}。
// 旧 tid 的会话/conv 不迁移：新映射自然开新会话，旧记录保留可查。
export function upsertChannelConv(channel: string, role: string, project?: string, chat?: { id: string; group: boolean }): Conv {
  const id = chat?.id ? `wecom:${channel}:${chat.id}` : `wecom:${channel}`;
  const chatMeta = chat ? { chatId: chat.id, chatKind: chat.group ? ("group" as const) : ("single" as const) } : {};
  const c = load();
  const now = new Date().toISOString();
  const v = c[id];
  if (v) { v.role = role; v.channel = channel; Object.assign(v, chatMeta); if (project) v.project = project; v.updatedAt = now; }
  else c[id] = { id, role, channel, ...chatMeta, ...(project ? { project } : {}), createdAt: now, updatedAt: now };
  save(c);
  return c[id];
}

// 列表标题合并 history 自动标题（v10）：convs.json title 为空时取瘦历史 hf.title
// 对齐 history.ts histFile 的键名规则：key=id:role，末段是角色、其余整段是 ticket（频道会话 id 自带冒号：wecom:频道:chatId，CU-1）。
// 清洗规则与 histFile 逐字节一致（保留 CJK 的单射规则），否则前缀匹配不上。
const histPrefixOf = (id: string, role: string) => {
  const parts = `${id}:${role}`.split(":");
  const roleName = parts.pop()!;
  const ticket = parts.join(":");
  const safe = ticket.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, "_");
  return `${safe}__${roleName}__`;
};

export function listConvs(): (Conv & { count: number })[] {
  const c = load();
  const out: (Conv & { count: number })[] = [];
  for (const v of Object.values(c)) {
    let title = v.title; let count = 0;
    try {
      const files = readdirSync(HIST_DIR).filter((f) => f.startsWith(histPrefixOf(v.id, v.role)) && f.endsWith(".json"));
      for (const f of files) {
        try {
          const hf = readHistFile(join(HIST_DIR, f));
          count += (hf.msgs ?? []).length;
          if (!title && hf.title) title = hf.title;
        } catch { /* 坏文件跳过 */ }
      }
    } catch { /* HIST_DIR 不存在 */ }
    out.push({ ...v, title, count });
  }
  return out.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
}

export function patchConv(id: string, patch: { title?: string; pinned?: boolean; role?: string; project?: string }): Conv {
  const c = load();
  const v = c[id];
  if (!v) throw new Error(`会话 ${id} 不存在`);
  if (patch.title !== undefined) v.title = String(patch.title).trim().slice(0, 60) || undefined;
  if (patch.pinned !== undefined) v.pinned = patch.pinned || undefined;
  if (patch.role !== undefined) v.role = String(patch.role); // 空会话原地换角色（有内容的会话由前端另开新线）
  // project：传空串 = 清除（跟随当前工作区）；传非空 = 钉到该项目
  if (patch.project !== undefined) { if (patch.project) v.project = patch.project; else delete v.project; }
  v.updatedAt = new Date().toISOString();
  save(c);
  return v;
}

// 删除 → 历史文件移入回收站（与工单会话同一 trash 目录，可恢复）
export function trashConv(id: string): { removed: number } {
  const c = load();
  if (!c[id]) throw new Error(`会话 ${id} 不存在`);
  const role = c[id].role;
  const trashDir = join(HIST_DIR, "trash");
  mkdirSync(trashDir, { recursive: true });
  const stamp = Date.now();
  let removed = 0;
  if (existsSync(HIST_DIR)) {
    for (const f of readdirSync(HIST_DIR).filter((x) => x.startsWith(histPrefixOf(id, role)) && x.endsWith(".json"))) {
      try { renameSync(join(HIST_DIR, f), join(trashDir, `${f}.${stamp}.json`)); removed++; } catch { /* 挪不动留着 */ }
    }
  }
  delete c[id];
  save(c);
  return { removed };
}

export function touchConv(id: string) {
  const c = load();
  if (c[id]) { c[id].updatedAt = new Date().toISOString(); save(c); }
}

// 极简工单形状：/prompt / runRole 对 c- 会话复用现有代码路径但不落 state.json
export function convTicket(id: string): import("./tickets").Ticket {
  const c = getConv(id);
  return { id, stage: "picked", project: c?.project, updatedAt: c?.updatedAt ?? "" };
}
