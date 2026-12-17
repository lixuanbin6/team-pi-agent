// snapshot-routes.ts — Task 0 安全网：路由清单 + kernel 导出符号表快照（拆分前后 diff 必须一致）
// 用法：bun scripts/snapshot-routes.ts          → 生成/覆盖基线 scripts/routes.snapshot.json
//       bun scripts/snapshot-routes.ts --check  → 对比基线，漂移即退出 1（每步重构后必跑）
// 快照含：路由 key 全集（防重复键静默覆盖/路由丢失）、模块导出面（防测试/桌面壳引用断裂）
import * as kernel from "../src/kernel";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const snapFile = join(here, "routes.snapshot.json");
const routes = kernel.routeKeys();
const exports = Object.keys(kernel).sort();
const snap = { generatedAt: new Date().toISOString().slice(0, 16), routeCount: routes.length, routes, exports };

if (process.argv.includes("--check")) {
  if (!existsSync(snapFile)) { console.error(`✗ 无基线快照 ${snapFile}，先不带 --check 跑一次`); process.exit(1); }
  const base = JSON.parse(readFileSync(snapFile, "utf8"));
  const drift: string[] = [];
  const lost = base.routes.filter((r: string) => !routes.includes(r));
  const added = routes.filter((r: string) => !base.routes.includes(r));
  const dupes = routes.filter((r: string, i: number) => routes.indexOf(r) !== i);
  if (lost.length) drift.push(`路由丢失: ${lost.join(", ")}`);
  if (added.length) drift.push(`路由新增: ${added.join(", ")}`);
  if (dupes.length) drift.push(`路由重复键（会被静默覆盖）: ${dupes.join(", ")}`);
  const eLost = base.exports.filter((r: string) => !exports.includes(r));
  const eAdded = exports.filter((r: string) => !base.exports.includes(r));
  if (eLost.length) drift.push(`导出丢失: ${eLost.join(", ")}`);
  if (eAdded.length) drift.push(`导出新增: ${eAdded.join(", ")}`);
  if (drift.length) { console.error(`✗ 快照漂移\n  - ${drift.join("\n  - ")}`); process.exit(1); }
  console.log(`✓ 快照一致：${routes.length} 路由 / ${exports.length} 导出`);
} else {
  writeFileSync(snapFile, `${JSON.stringify(snap, null, 2)}\n`);
  console.log(`✓ 基线已写入 ${snapFile}（${routes.length} 路由 / ${exports.length} 导出）`);
}
