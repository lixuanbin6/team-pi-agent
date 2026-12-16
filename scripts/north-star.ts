// north-star.ts — 北极星基线统计（product/ROADMAP Now 快收包 / PRODUCT-PLAN §10 度量体系）
//
// 北极星：每周经状态机完整走通（picked → deployed）的工单数。
// 数据源：WF_ROOT/state.json 的 tickets[].events（type=stage 的流转历史，含中断恢复记录）。
//
// 口径：
//   * managed 工单：排除 __global__（全局对话）与 wecom: 前缀（企微会话）——它们不是工单；
//     archived 工单计入（当周走通过就该算，归档不抹历史）。
//   * 「走通」= events 存在 `→ deployed` 的 stage 流转；老数据无 events 时以 stage==="deployed"
//     的 updatedAt 兜底，并在输出中标注 inferred（推断口径，可信度低于事件记录）。
//   * 周 = ISO 周（year-Www），按 deployed 到达时间归属。
//
// 用法：
//   bun scripts/north-star.ts              # 人话报表
//   bun scripts/north-star.ts --json       # 机器可读（供看板/周报管道消费）
//   bun scripts/north-star.ts --weeks 8    # 最近 N 周明细（默认全部历史）
//
// 只读脚本：不写任何文件；目录可用 PI_WORKFLOWS_ROOT 覆盖（测试/演练用），默认运行时目录。
// PLAN-MEMORY-LIFECYCLE D：顺手输出记忆健康指标（总量/重复指纹组/零召回占比）——mem0 不可达或未配置时
// 降级为提示，不阻塞北星主报表；指纹分组复用 src/core/memory-gc.ts 纯函数（与合并脚本同一真相源）。
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gcFetchScopeMemories, knownMemoryScopes, memoryGlobalUrl, planMerge } from "../src/core/memory-gc";
import { MEMORY_HITS_FILE, readAllMemoryHits } from "../src/core/memory-hits";

interface StageEvent { at: string; type: string; detail: string }
interface Ticket {
  id: string; stage: string; updatedAt: string; archived?: boolean;
  project?: string; events?: StageEvent[];
}
interface State { tickets?: Record<string, Ticket> }

const WF_ROOT = process.env.PI_WORKFLOWS_ROOT || join(homedir(), ".pi/workspaces/pi-workflows");
const args = process.argv.slice(2);
const AS_JSON = args.includes("--json");
const weeksArg = args.find((a) => a.startsWith("--weeks"));
const WEEKS_LIMIT = weeksArg ? Number(weeksArg.split("=")[1] ?? args[args.indexOf(weeksArg) + 1] ?? 0) : 0;

const isManaged = (t: Ticket): boolean => !!t && t.id !== "__global__" && !t.id.startsWith("wecom:");

/** ISO 周标签：2026-W50。周一为一周之始。 */
function isoWeek(dateStr: string): string {
  const d = new Date(dateStr);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = (target.getUTCDay() + 6) % 7; // 周一=0
  target.setUTCDate(target.getUTCDate() - dayNum + 3); // 移到本周周四（ISO 周属于周四所在年）
  const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const fDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - fDayNum + 3);
  const week = 1 + Math.round((target.getTime() - firstThursday.getTime()) / (7 * 86400000));
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** PLAN-MEMORY-LIFECYCLE D：记忆健康指标。任何一步不可用都降级为 note（北星主报表永不因 mem0 挂掉而失败） */
async function collectMemoryHealth(timeoutMs = 5000) {
  const url = memoryGlobalUrl();
  if (!url) return { note: "memory.json 未配 url，跳过记忆指标" };
  const scopes = knownMemoryScopes();
  if (!scopes.length) return { note: "无已知 workspace scope，跳过记忆指标" };
  const hasSidecar = existsSync(MEMORY_HITS_FILE);
  const sidecar = hasSidecar ? readAllMemoryHits() : null;
  let total = 0, dupGroups = 0, redundant = 0, zero = 0, errors = 0;
  const perScope: Array<{ scope: string; total: number; duplicateGroups: number; zeroRecall?: number; error?: string }> = [];
  for (const scope of scopes) {
    const cell: { scope: string; total: number; duplicateGroups: number; zeroRecall?: number; error?: string } = { scope, total: 0, duplicateGroups: 0 };
    try {
      const items = await gcFetchScopeMemories(url, scope, timeoutMs);
      const groups = planMerge(items);
      cell.total = items.length;
      cell.duplicateGroups = groups.length;
      const z = sidecar ? items.filter((x) => !(Number(sidecar[x.id]?.hits) > 0)).length : undefined;
      if (z !== undefined) cell.zeroRecall = z;
      total += items.length;
      dupGroups += groups.length;
      redundant += groups.reduce((n, g) => n + g.deletes.length, 0);
      if (z !== undefined) zero += z;
    } catch (e: any) { cell.error = String(e?.message ?? e); errors++; }
    perScope.push(cell);
  }
  return {
    totalMemories: total,
    duplicateGroups: dupGroups,
    redundantEntries: redundant, // 指纹+相似度双重确认后可删的冗余条数（合并脚本的 dry-run 计划量级）
    ...(sidecar
      ? { zeroRecallEntries: zero, zeroRecallRatio: total ? Number((zero / total).toFixed(4)) : null, recallTrackedIds: Object.keys(sidecar).length }
      : { note: "memory-hits.json 不存在（无召回计数 sidecar），零召回占比跳过" }),
    ...(errors ? { fetchErrors: errors } : {}),
    perScope,
  };
}

if (!existsSync(join(WF_ROOT, "state.json"))) {
  console.error(`state.json 不存在：${WF_ROOT}（可用 PI_WORKFLOWS_ROOT 覆盖目录）`);
  process.exit(1);
}
const state: State = JSON.parse(readFileSync(join(WF_ROOT, "state.json"), "utf8"));
const tickets = Object.values(state.tickets ?? {}).filter(isManaged);

// 每张票的 deployed 首次到达时间（事件记录优先，updatedAt 兜底推断）；一票多轮 deployed（回退重走）只计首次
const deployments = Object.values(
  tickets.flatMap((t): Array<{ id: string; at: string; inferred: boolean; project?: string }> => {
    const evHit = (t.events ?? [])
      .filter((e) => e.type === "stage" && /\u2192\s*deployed$/.test(e.detail))
      .map((e) => ({ id: t.id, at: e.at, inferred: false, project: t.project }));
    let hits = evHit;
    if (hits.length === 0 && t.stage === "deployed" && t.updatedAt) {
      hits = [{ id: t.id, at: t.updatedAt, inferred: true, project: t.project }];
    }
    return hits;
  }).reduce((m, d) => {
    const prev = m[d.id];
    if (!prev || d.at < prev.at) m[d.id] = d;
    return m;
  }, {} as Record<string, { id: string; at: string; inferred: boolean; project?: string }>),
).sort((a, b) => a.at.localeCompare(b.at));

// 周聚合
const byWeek = new Map<string, { count: number; ids: string[]; inferred: number }>();
for (const d of deployments) {
  const wk = isoWeek(d.at);
  const cell = byWeek.get(wk) ?? { count: 0, ids: [], inferred: 0 };
  cell.count += 1;
  cell.ids.push(d.id);
  if (d.inferred) cell.inferred += 1;
  byWeek.set(wk, cell);
}
const weeks = [...byWeek.entries()].sort(([a], [b]) => a.localeCompare(b));
const shown = WEEKS_LIMIT > 0 ? weeks.slice(-WEEKS_LIMIT) : weeks;

// 阶段分布（当前活跃视图）+ 中断恢复统计（支撑指标：断点续跑）
const stageDist: Record<string, number> = {};
for (const t of tickets) stageDist[t.stage] = (stageDist[t.stage] ?? 0) + 1;
const recoverCount = tickets.reduce((n, t) => n + (t.events ?? []).filter((e) => e.type === "recover").length, 0);
const stageFlowCount = tickets.reduce((n, t) => n + (t.events ?? []).filter((e) => e.type === "stage").length, 0);

const memoryHealth = await collectMemoryHealth(); // 顶部 await：JSON/人话两个输出分支都要用

if (AS_JSON) {
  console.log(JSON.stringify({
    northStar: "weekly tickets fully walked picked→deployed",
    generatedAt: new Date().toISOString(),
    totalTickets: tickets.length,
    totalDeployed: deployments.length,
    inferredDeployed: deployments.filter((d) => d.inferred).length,
    weekly: weeks.map(([week, c]) => ({ week, count: c.count, ids: c.ids, inferred: c.inferred })),
    recentWeeks: WEEKS_LIMIT > 0 ? shown.map(([week, c]) => ({ week, count: c.count })) : undefined,
    stageDistribution: stageDist,
    recoverEvents: recoverCount,
    stageFlowEvents: stageFlowCount,
    memory: memoryHealth,
  }, null, 2));
} else {
  console.log(`北极星基线（每周经状态机走通 picked→deployed 的工单数）`);
  console.log(`数据源: ${WF_ROOT}/state.json  |  managed 工单: ${tickets.length}  |  历史走通: ${deployments.length}${deployments.some((d) => d.inferred) ? `（其中 ${deployments.filter((d) => d.inferred).length} 张为 updatedAt 推断，无事件记录）` : ""}`);
  console.log("");
  console.log("周走通明细：");
  if (shown.length === 0) console.log("  （暂无 deployed 记录——这正是基线为零的真实状态）");
  for (const [week, c] of shown) {
    console.log(`  ${week}  ${"█".repeat(Math.min(c.count, 30))} ${c.count} 张${c.inferred ? `（${c.inferred} 推断）` : ""}  [${c.ids.join(", ")}]`);
  }
  console.log("");
  console.log(`当前阶段分布: ${Object.entries(stageDist).map(([s, n]) => `${s}=${n}`).join("  ")}`);
  console.log(`中断恢复事件: ${recoverCount} 次 / 阶段流转事件: ${stageFlowCount} 次（断点续跑机制运转痕迹）`);
  console.log("");
  // PLAN-MEMORY-LIFECYCLE D：记忆健康（mem0 未配/不可达时 collectMemoryHealth 返回 note，不打断主报表）
  if (memoryHealth.note) {
    console.log(`记忆健康：${memoryHealth.note}`);
  } else {
    const ratio = typeof memoryHealth.zeroRecallRatio === "number" ? `零召回占比 ${(memoryHealth.zeroRecallRatio * 100).toFixed(1)}%（sidecar 跟踪 ${memoryHealth.recallTrackedIds} 条）` : "零召回占比跳过（无 sidecar）";
    console.log(`记忆健康：总量 ${memoryHealth.totalMemories} 条 / 重复指纹组 ${memoryHealth.duplicateGroups} 组（冗余 ${memoryHealth.redundantEntries} 条，可跑 scripts/memory-merge.ts 复核） / ${ratio}${memoryHealth.fetchErrors ? ` / ${memoryHealth.fetchErrors} 个 scope 拉取失败` : ""}`);
  }
}
