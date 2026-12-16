// memory-merge.ts — 记忆存量合并（PLAN-MEMORY-LIFECYCLE 一期 A）
//
// 背景（计划 §0 实测）：写入端无先查后写，mem0 LLM 抽取对措辞级去重不可靠——scope=hlk-be-parent 434 条里
// 前缀指纹检出 29 组重复涉及 90 条（最狠一组 ×11）。本脚本对存量做一次保守合并：
//   ①前 30 字符归一化指纹（去空白/【】|，。：）分组 ②组内与「最优保留条」的 Dice 相似度 ≥0.75 才删。
//
// 用法：bun scripts/memory-merge.ts [--scope <scope>] [--url <mem0-url>] [--apply]
//   默认 dry-run：打印合并计划（组数/涉及条数/每组保留谁删谁），不写 mem0；
//   --apply：先备份后删——artifacts/memory-cleanup/<时间戳>-merge-<scope>.jsonl（id/memory/metadata/created_at/
//   user_id 全量字段，文本可经 POST /memory/add 重灌），再逐条 DELETE（单条失败不影响其余）。
//
// scope：--scope 指定单个；缺省遍历 PI_WORKFLOWS_ROOT 下全部 workspace scope（knownMemoryScopes，计划风险表 #3）。
// 判定逻辑（指纹/相似度/保留规则）全在 src/core/memory-gc.ts 纯函数层——与 GC、north-star 共用同一真相源。
//
// 退出码：0 = 成功（含无可合并项）；1 = 配置缺失（无 url / 无 scope / 拉取全败）；2 = 用法错误。
import { join } from "node:path";
import {
  backupMemoriesJsonl, gcFetchScopeMemories, knownMemoryScopes, MEMORY_CLEANUP_DIR,
  memoryGlobalUrl, planMerge, safeTag, stampNow,
} from "../src/core/memory-gc";
import { memDelete, type MemCfg } from "../src/memory";

function usage(): never {
  console.error("用法：bun scripts/memory-merge.ts [--scope <scope>] [--url <mem0-url>] [--apply]");
  console.error("  默认 dry-run 只打印计划；--apply 先备份（artifacts/memory-cleanup/<stamp>-merge-<scope>.jsonl）后逐条删除");
  process.exit(2);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((a) => a === "--help" || a === "-h")) usage();
  const apply = args.includes("--apply");
  const flagValue = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--apply") continue;
    if (a === "--scope" || a === "--url") { i++; continue; } // 带值参数：值一并不是独立 flag
    console.error(`未知参数：${a}`); usage();
  }

  const url = flagValue("--url") ?? memoryGlobalUrl();
  if (!url) { console.error("未找到 mem0 url：请 --url 指定，或在 PI_WORKFLOWS_ROOT/memory.json 配置 {\"url\": ...}"); process.exit(1); }
  const scopeArg = flagValue("--scope");
  const scopes = scopeArg ? [scopeArg] : knownMemoryScopes();
  if (!scopes.length) { console.error("没有已知 workspace scope（PI_WORKFLOWS_ROOT 下无 projects/agents 工作区）"); process.exit(1); }

  const stamp = stampNow();
  let planGroups = 0, planInvolved = 0, planDelete = 0;
  const perScope: Array<{ scope: string; items: Awaited<ReturnType<typeof gcFetchScopeMemories>>; groups: ReturnType<typeof planMerge> }> = [];

  for (const scope of scopes) {
    let items;
    try { items = await gcFetchScopeMemories(url, scope); }
    catch (e) { console.error(`[${scope}] 拉取失败，跳过：${(e as Error).message}`); continue; }
    const groups = planMerge(items);
    const involved = groups.reduce((n, g) => n + 1 + g.deletes.length, 0); // keeper + deletes
    const del = groups.reduce((n, g) => n + g.deletes.length, 0);
    planGroups += groups.length; planInvolved += involved; planDelete += del;
    console.log(`[${scope}] 共 ${items.length} 条 → 指纹组 ${groups.length} 组（涉及 ${involved} 条），计划删 ${del} 条`);
    for (const g of groups) {
      const at = (g.keep.metadata as any)?.at ? `，最新 ${(g.keep.metadata as any).at.slice(0, 10)}` : "，无时间戳";
      console.log(`  组[${g.fingerprint}] 保留 ${g.keep.id}（${g.keep.memory.slice(0, 40)}${at}）；删 ${g.deletes.length} 条: ${g.deletes.map((d) => d.id).join(", ")}`);
    }
    perScope.push({ scope, items, groups });
  }

  console.log(`\n合计：${planGroups} 组 / 涉及 ${planInvolved} 条 / 计划删 ${planDelete} 条`);
  if (!planDelete) { console.log("没有可合并的重复组（或相似度都低于阈值——保守保留）"); return; }

  if (!apply) {
    console.log(`dry-run：未写入 mem0。确认无误后加 --apply（会先备份到 ${MEMORY_CLEANUP_DIR}/ 再删）`);
    return;
  }

  // --apply：备份先行——单 scope 备份成功才进入该 scope 的删除；删除逐条容错
  let ok = 0, fail = 0;
  const cfg: MemCfg = { url, enabled: true, scope: "merge" };
  for (const { scope, groups } of perScope) {
    const doomed = groups.flatMap((g) => g.deletes);
    if (!doomed.length) continue;
    const backupFile = join(MEMORY_CLEANUP_DIR, `${stamp}-merge-${safeTag(scope)}.jsonl`);
    backupMemoriesJsonl(doomed.map((d) => ({ ...d, scope })), backupFile);
    console.log(`[${scope}] 已备份 ${doomed.length} 条 → ${backupFile}，开始删除…`);
    for (const d of doomed) {
      try { await memDelete(cfg, d.id); ok++; }
      catch (e) { fail++; console.error(`  删除失败 ${d.id}：${(e as Error).message}（备份可重灌）`); }
    }
  }
  console.log(`\n完成：删除成功 ${ok} 条${fail ? `，失败 ${fail} 条（下轮 dry-run 复查，备份可 POST /memory/add 重灌）` : ""}`);
}

main().catch((e) => { console.error(`执行失败：${(e as Error).message}`); process.exit(1); });
