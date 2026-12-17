// backfill-related.ts — 存量票补 related 迁移（PLAN-FE-BE-WORKFLOW §7「存量前端票迁移策略」/ BATCH-EXEC 任务 3.3）
//
// 背景：FE-BE 需求聚合卡按 related[] 连通分量组卡，但 P2/P3 落地前建的存量票没有 related（或只有单向边），
// 同一需求的几张票聚不成组。本脚本扫描工单存储，按两条规则找「能对应到同一需求但 related 为空」的票：
//   规则 A（父票字段）：fanParent 指向的父票（fanout 拆分组，星型：父 ↔ 各子，子互不互联）
//   规则 B（工单号前缀）：一个工单号是另一个的「基号+分隔符后缀」（如 HLKCRM-5001 / HLKCRM-5001-touch）
// 纯数字相邻（HLKCRM-6000 / HLKCRM-6001）不算前缀关系——那是两张独立工单，乱连会污染聚合卡。
//
// 用法：bun scripts/backfill-related.ts <数据目录> [--apply]
//   默认 dry-run：只打印补 related 计划，不写任何文件；
//   --apply：写之前先把原 state.json 快照到同目录 state.json.bak-related-<时间戳>，再原子写回（tmp+rename）。
//
// 安全边界（硬约束）：
//   * 只对传入的数据目录操作（目录形态 = WF_ROOT，其下有 state.json）；
//   * 拒绝一切位于 ~/.pi 下的路径——本脚本永远不读写真实运行时数据，自测/演练请用临时目录拷贝。
//
// 退出码：0 = 成功（含无可补项）；1 = state.json 缺失/损坏；2 = 用法错误；3 = 命中 ~/.pi 安全护栏。
import { copyFileSync, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Ticket } from "../src/core/tickets";

interface State { tickets?: Record<string, Ticket>; retros?: Record<string, string> }

export interface BackfillPlan {
  rule: "fanParent" | "prefix"; // 命中的配对规则
  anchor: string;               // 星型锚（fanout 父票 / 前缀基号）
  members: string[];            // 组成员（全部存在于 state，按 id 字典序）
  additions: Record<string, string[]>; // 票 id → 该票 related 需新增的 id（只包含 related 为空的目标票；已带 related 的票不动）
}

const isManaged = (t: Ticket): boolean =>
  !!t && t.id !== "__global__" && !t.id.startsWith("wecom:") && !t.archived;

const hasRelated = (t: Ticket): boolean => (t.related ?? []).length > 0;

/** 规则 B：a 是否为 b 的「基号+分隔符后缀」（b = a + sep + 尾段，sep ∈ {-, _}；纯数字相邻不认） */
function extendsId(base: string, ext: string): boolean {
  for (const sep of ["-", "_"]) {
    if (ext.length > base.length && ext.startsWith(base) && ext[base.length] === sep) return true;
  }
  return false;
}

/** 星型锚选择：fanout 父票优先；前缀组取被别人扩展的基号（最短）；兜底 id 字典序最小（稳定） */
export function pickAnchorOf(members: string[], tickets: Record<string, Ticket>): string {
  const byId = [...members].sort();
  const fanParentTarget = byId.find((id) => byId.some((x) => tickets[x]?.fanParent === id));
  if (fanParentTarget) return fanParentTarget;
  const base = byId.find((id) => byId.some((x) => x !== id && extendsId(id, x)));
  return base ?? byId[0];
}

/** 扫描并生成补 related 计划（纯函数，可单测）。只对 related 为空的票出计划；已带 related 的票保持原样。 */
export function planBackfill(state: State): BackfillPlan[] {
  const tickets = state.tickets ?? {};
  const ids = Object.values(tickets).filter(isManaged).map((t) => t.id).sort();
  const idSet = new Set(ids);
  // 并查集：只在现存票之间连边
  const parent = new Map(ids.map((id) => [id, id]));
  const find = (x: string): string => { let r = x; while (parent.get(r) !== r) r = parent.get(r)!; return r; };
  const union = (a: string, b: string) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  const ruleOf = new Map<string, "fanParent" | "prefix">();

  for (const id of ids) {
    const t = tickets[id]!;
    // 规则 A：fanParent 指向的父票存在 → 与父票连边（星型，子不互连）
    if (t.fanParent && idSet.has(t.fanParent)) {
      union(id, t.fanParent);
      ruleOf.set(id, "fanParent");
    }
  }
  for (const [i, a] of ids.entries()) {
    for (const b of ids.slice(i + 1)) {
      // 规则 B：基号+分隔符后缀（双向判，取长者为扩展号）
      if (extendsId(a, b) || extendsId(b, a)) {
        union(a, b);
        if (!ruleOf.has(a) && !ruleOf.has(b)) ruleOf.set(a, "prefix");
      }
    }
  }

  const comps = new Map<string, string[]>();
  for (const id of ids) {
    const root = find(id);
    (comps.get(root) ?? comps.set(root, []).get(root)!).push(id);
  }

  const plans: BackfillPlan[] = [];
  for (const members of comps.values()) {
    if (members.length < 2) continue;
    const anchor = pickAnchorOf(members, tickets);
    const targets = members.filter((id) => !hasRelated(tickets[id]!));
    if (!targets.length) continue; // 组内没有 related 为空的票 → 无事可做
    const additions: Record<string, string[]> = {};
    for (const id of targets) {
      if (id === anchor) continue;
      additions[id] = [anchor];
    }
    if (anchor && targets.filter((id) => id !== anchor).length) {
      additions[anchor] = targets.filter((id) => id !== anchor);
    }
    if (!Object.keys(additions).length) continue;
    plans.push({
      rule: ruleOf.get(anchor) ?? (members.some((id) => ruleOf.get(id) === "fanParent") ? "fanParent" : "prefix"),
      anchor,
      members,
      additions,
    });
  }
  return plans.sort((a, b) => a.anchor.localeCompare(b.anchor));
}

function usage(): never {
  console.error("用法：bun scripts/backfill-related.ts <数据目录> [--apply]");
  console.error("  <数据目录>：含 state.json 的目录（WF_ROOT 形态）；默认 dry-run 只打印计划");
  process.exit(2);
}

function main() {
  const args = process.argv.slice(2).filter((a) => a !== "--apply");
  const apply = process.argv.includes("--apply");
  if (process.argv.length < 3 || args.length !== 1) usage();
  const dir = resolve(args[0]);

  // 安全护栏：真实运行时禁入（本脚本只该对拷贝出来的数据目录演练/操作）。
  // realpath 归一后再比对：传符号链接（如 ln -s ~/.pi /tmp/x）也识得破；目标不存在时取最近存在的祖先做 realpath；
  // 两侧统一小写比对（大小写不敏感文件系统也归一）。
  const realOf = (p: string): string => {
    let cur = resolve(p);
    while (!existsSync(cur)) { const up = dirname(cur); if (up === cur) break; cur = up; }
    try { return realpathSync(cur); } catch { return cur; }
  };
  const dirReal = realOf(dir).toLowerCase();
  const piReal = realOf(join(homedir(), ".pi")).toLowerCase();
  if (dirReal === piReal || dirReal.startsWith(`${piReal}/`) || dirReal.startsWith(`${piReal}\\`)) {
    console.error(`拒绝操作：传入目录（真实路径 ${dirReal}）位于 ~/.pi 下——本脚本禁止读写真实运行时数据，请对临时目录拷贝操作`);
    process.exit(3);
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) { console.error(`数据目录不存在或不是目录：${dir}`); process.exit(2); }
  const stateFile = join(dir, "state.json");
  if (!existsSync(stateFile)) { console.error(`${stateFile} 不存在——数据目录形态应为 WF_ROOT（其下有 state.json）`); process.exit(1); }
  let state: State;
  try { state = JSON.parse(readFileSync(stateFile, "utf8")); }
  catch (e) { console.error(`state.json 解析失败：${(e as Error).message}`); process.exit(1); }

  const plans = planBackfill(state);
  const totalAdd = plans.reduce((n, p) => n + Object.keys(p.additions).length, 0);
  if (!plans.length) {
    console.log("没有可补的组：可配对票都已带 related，或找不到同需求配对（fanParent / 工单号前缀）");
    process.exit(0);
  }
  for (const [i, p] of plans.entries()) {
    console.log(`[组${i + 1}] 规则=${p.rule} 锚=${p.anchor}`);
    console.log(`  成员: ${p.members.join("、")}`);
    for (const [id, add] of Object.entries(p.additions)) console.log(`  补 related: ${id} → [${add.join("、")}]`);
  }
  if (!apply) {
    console.log(`\ndry-run 结束：共 ${plans.length} 组 / ${totalAdd} 票待补 related。确认无误后加 --apply 执行（写前自动快照备份）。`);
    process.exit(0);
  }

  // 写入：先快照原文件到同目录（带时间戳，重名追加序号），再 tmp+rename 原子替换——与内核 saveState 同口径
  const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14); // YYYYMMDDHHMMSS（UTC，仅作备份名）
  let backup = `${stateFile}.bak-related-${ts}`;
  for (let n = 2; existsSync(backup); n++) backup = `${stateFile}.bak-related-${ts}-${n}`;
  copyFileSync(stateFile, backup);
  const now = new Date().toISOString();
  for (const p of plans) {
    for (const [id, add] of Object.entries(p.additions)) {
      const t = state.tickets![id]!;
      t.related = [...new Set([...(t.related ?? []), ...add])];
      t.updatedAt = now; // 与 linkRelated/starLink 同口径：补关联即刷新活动时间（聚合卡计时基准）
    }
  }
  const tmp = `${stateFile}.tmp-backfill`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, stateFile);
  console.log(`\n已写入 ${stateFile}：${plans.length} 组 / ${totalAdd} 票补 related。原文件快照：${backup}`);
}

if (import.meta.main) main();
