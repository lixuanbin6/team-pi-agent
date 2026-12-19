// history.ts — 瘦历史（kernel 侧 JSON；pi 原生 jsonl 由 SessionManager 管）
// 文件结构 {title?, sessionFile?, decisions?, msgs}；旧文件是纯数组，读取时兼容
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { HIST_DIR, PI_SESSION_DIR } from "./paths";
import type { Plan } from "./plan-store"; // 仅类型：避免运行时循环依赖

export interface HistMsg { at: string; role: string; who: string; text: string; image?: string }
export interface HistFile { title?: string; sessionFile?: string; decisions?: string[]; msgs: HistMsg[]; plans?: Plan[]; carryFrom?: number }

export const readHistFile = (file: string): HistFile => {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  return Array.isArray(raw) ? { msgs: raw } : raw; // 旧版纯数组 → 无 title
};

// 会话 key 拆解（CU-1 后频道 key 有四段：wecom:频道:chatId:role）：末段是角色，其余整段是 ticket。
// 此前按第一个冒号拆，多段 key 会让所有频道/群聊的历史互相覆盖到同一批文件。
// 文件名清洗必须「单射」：不同 ticket 不得折叠出同一文件名。旧正则写坏（\\u 双反斜杠 → CJK 未保留，
// 且逐字折叠后同长度中文名全部撞名——CU-1 隔离测试实锤：测试频道/空闲频道互开对方 sessionFile 串历史）。
// 现规则：保留字母数字/_/-/CJK，其余折叠 _。存量文件全是 ASCII 名，零迁移影响。
const splitKey = (key: string): [string, string] => {
  const i = key.lastIndexOf(":");
  return i <= 0 ? [key, ""] : [key.slice(0, i), key.slice(i + 1)];
};

export function histFile(key: string, seq = 1) {
  const [ticket, roleName] = splitKey(key);
  const safe = ticket.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, "_");
  // ponytail: seq=1 读旧版无后缀文件，兼容已有数据；写始终带后缀
  if (seq === 1) {
    const legacy = join(HIST_DIR, `${safe}__${roleName}.json`);
    if (existsSync(legacy)) return legacy;
  }
  return join(HIST_DIR, `${safe}__${roleName}__${seq}.json`);
}

const activeSeqOf = new Map<string, number>();
export function maxSeqInDir(key: string): number {
  if (!existsSync(HIST_DIR)) return 0;
  const [ticket, roleName] = splitKey(key);
  const safe = ticket.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, "_"); // 与 histFile 同规则（prefix 扫描口径一致）
  const prefix = `${safe}__${roleName}__`;
  let max = 0;
  for (const f of readdirSync(HIST_DIR)) {
    if (!f.startsWith(prefix) || !f.endsWith(".json")) continue;
    const seq = Number(f.slice(prefix.length, -5));
    if (Number.isInteger(seq)) max = Math.max(max, seq);
  }
  return max;
}
export const curSeq = (key: string) => activeSeqOf.get(key) ?? Math.max(1, maxSeqInDir(key));
// 事件/帧的线标识：会话线重开（curSeq>1）时带 #seq，UI 按视图线过滤。
// 插件帧与正文帧必须用同一个口径——否则重开后的会话只看得到正文、收不到插件状态（2026-12-11 实测）。
// 放 history 而不是 agent.ts：extension-ui 要用它，而 agent.ts 依赖 extension-ui（避免循环 import）。
export const ekey = (key: string) => curSeq(key) > 1 ? `${key}#${curSeq(key)}` : key;
export const setActiveSeq = (key: string, seq: number) => { activeSeqOf.set(key, seq); };
export const deleteActiveSeq = (key: string) => { activeSeqOf.delete(key); };
export const loadHist = (key: string, seq = curSeq(key)): HistMsg[] => {
  try { return readHistFile(histFile(key, seq)).msgs; } catch { return []; }
};
export function writeHist(key: string, seq: number, hf: HistFile) {
  mkdirSync(HIST_DIR, { recursive: true });
  // 原子写：temp + rename——强退半写只留 .tmp 残片，目标文件要么旧要么新，绝不半份（审查 Important #1 根源消除）
  const target = histFile(key, seq);
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, JSON.stringify(hf, null, 2));
  renameSync(tmp, target);
}
// 当前活跃 seq 的整文件读写（plan-store 持久化挂载点）：无文件返回 null，异常视同无文件
export function readCurrentHist(key: string): { seq: number; file: HistFile } | null {
  const seq = curSeq(key);
  const file = histFile(key, seq);
  if (!existsSync(file)) return null;
  try { return { seq, file: readHistFile(file) }; }
  catch (e) {
    // 损坏 ≠ 不存在：静默吞掉会让后续写路径用空文件覆盖整份历史（审查 Important #1）
    throw new Error(`历史文件损坏，拒绝在其上读写（需人工恢复）: ${file}`);
  }
}
export function writeCurrentHist(key: string, file: HistFile): void {
  writeHist(key, curSeq(key), file);
}
export function appendHist(key: string, who: string, text: string, image?: string) {
  if (!text.trim() && !image) return;
  const seq = curSeq(key);
  const file = histFile(key, seq);
  let hf: HistFile = { msgs: [] };
  try { hf = readHistFile(file); } catch {}
  // v10 自动标题：首条用户消息前 24 字（已有标题/重命名/斜杠命令不覆盖；系统注入不算）
  const isFirstUser = who === "user" && !hf.msgs.some((m) => m.who === "user");
  hf.msgs.push({ at: new Date().toISOString(), role: splitKey(key)[1], who, text: text.slice(0, 65536), ...(image ? { image } : {}) } as any);
  if (isFirstUser && !hf.title && !text.trim().startsWith("/")) {
    hf.title = text.replace(/\s+/g, " ").trim().slice(0, 24) || undefined;
  }
  // ponytail: 纠偏即记录——user 纠偏消息时在瘦 JSON 头部累积「口径决议」，超长会话 /clear 后新会话首条 system 注入，防口径遗忘
  if (who === "user" && /(口径|不对|应该是|改成|保持一致|你对比的|其实|别用|换.*分支)/.test(text) && !text.startsWith("/")) {
    hf.decisions ??= [];
    const line = `${new Date().toISOString().slice(5, 16)} ${text.slice(0, 200)}`;
    if (!hf.decisions.includes(line)) hf.decisions.push(line);
    if (hf.decisions.length > 20) hf.decisions.splice(0, hf.decisions.length - 20);
  }
  writeHist(key, seq, hf);
}

// 旧瘦历史一次性迁入 pi SessionManager：丢掉无 user 对应的启动回复，合并同角色连续消息
export function normalizeHistory(msgs: HistMsg[]): HistMsg[] {
  const out: HistMsg[] = [];
  for (const m of msgs.filter((x) => x.text.trim())) {
    const who = m.who === "user" || m.who === "你" ? "user" : "assistant";
    if (who === "assistant" && !out.length) continue;
    const last = out[out.length - 1];
    if (last?.who === who) last.text += `\n\n${m.text}`;
    else out.push({ ...m, who });
  }
  if (out.at(-1)?.who === "user") out.pop(); // 只迁完整轮次，避免恢复后连续两个 user
  return out;
}

export { HIST_DIR, PI_SESSION_DIR };
