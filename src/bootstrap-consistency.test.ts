// bootstrap-consistency.test.ts — 仓库 bootstrap 自洽性防呆（workflow.json × roles.json）
// 背景：2026-12-10 sync-bootstrap --fix 把过期的运行时副本覆盖回仓库——fe-developer 角色卡、全角色 description、
// analyst 契约段丢失，而 workflow.json 仍引用 fe-developer；当时全套测试照样通过，没有任何闸门拦住。
// 同类事故第二次出现（首次 2026-11-23 方向写反丢角色），按「第二次就做防呆」补机器检查。
// 范围：只读仓库 pi-workflows-bootstrap/，不碰运行时；运行时与仓库的对账由 scripts/sync-bootstrap.sh 负责。
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const BOOT = join(import.meta.dir, "..", "pi-workflows-bootstrap");
const readJson = (file: string): any => JSON.parse(readFileSync(join(BOOT, file), "utf8"));
const workflow = readJson("workflow.json");
const rolesRaw = readJson("roles.json");
// roles.json 两种形态都认：顶层扁平 {analyst:{…}} 或包了一层 {roles:{…}}（与 src/role-config.ts 同口径）
const ROLES: Record<string, any> = rolesRaw.roles ?? rolesRaw;

/** 递归收集 workflow.json 里所有 `role` 引用及其节路径（如 developing / developing.frontend / done.risk） */
function collectRoleRefs(node: any, path = "", out: { path: string; role: unknown }[] = []): { path: string; role: unknown }[] {
  if (!node || typeof node !== "object") return out;
  if ("role" in node) out.push({ path: path || "<root>", role: node.role });
  for (const [key, child] of Object.entries(node)) {
    if (child && typeof child === "object") collectRoleRefs(child, path ? `${path}.${key}` : key, out);
  }
  return out;
}

describe("bootstrap 自洽：workflow.json × roles.json", () => {
  test("workflow.json 引用的每个角色都必须有角色卡（丢角色卡 = 该阶段运行时直接报「未知角色」）", () => {
    const refs = collectRoleRefs(workflow);
    expect(refs.length).toBeGreaterThan(0);
    const missing = refs.filter((r) => typeof r.role !== "string" || !ROLES[r.role as string]).map((r) => `${r.path} → ${String(r.role)}`);
    expect(missing).toEqual([]);
  });

  test("每个角色卡都有非空 systemPrompt / description 与 tools 数组（FE-BE P1 全角色补描述）", () => {
    const bad = Object.entries(ROLES)
      .filter(([, v]) => !v || typeof v.systemPrompt !== "string" || !v.systemPrompt.trim() || typeof v.description !== "string" || !v.description.trim() || !Array.isArray(v.tools))
      .map(([name, v]) => `${name}（systemPrompt:${!!v?.systemPrompt} description:${!!v?.description} tools:${Array.isArray(v?.tools)}）`);
    expect(bad).toEqual([]);
  });

  test("阶段下的覆盖节（frontend/light/risk 等）必须带 role 或 prompt，避免空节静默失效", () => {
    const empty: string[] = [];
    for (const [stage, cfg] of Object.entries<any>(workflow)) {
      if (!cfg || typeof cfg !== "object") continue;
      for (const [key, child] of Object.entries<any>(cfg)) {
        if (child && typeof child === "object" && !("role" in child) && !("prompt" in child)) empty.push(`${stage}.${key}`);
      }
    }
    expect(empty).toEqual([]);
  });
});
