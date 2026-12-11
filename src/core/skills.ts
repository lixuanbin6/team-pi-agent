// skills.ts — 技能扫描（四根：用户级 + _shared + 项目 + agent；漏根=「生成了但 UI 不显示」）
// F2-3：同名遮蔽显式化——后根覆盖前根（注入语义不变），先出现的同名条目标 shadowed:true
// （仍列出供 UI 展示来源，但 agent.ts 注入时过滤掉）；每条带 source 根标签 + path。
import { readFileSync, readdirSync, existsSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { AGENT_DIR, WF_ROOT } from "./paths";
import { workspaceConfigFile, getCurrentWorkspace } from "./workspace";

export interface SkillRootEntry { dir: string; label: "user" | "shared" | "project" | "agent" }

export function skillRootEntries(workspace = getCurrentWorkspace()): SkillRootEntry[] {
  // ponytail: 用户级 ~/.pi/agent/skills 也算（Skill 生成器落这里；与 git-worktree-flow 等并列）
  const roots: SkillRootEntry[] = [
    { dir: join(AGENT_DIR, "skills"), label: "user" },
    { dir: join(WF_ROOT, "_shared", "skills"), label: "shared" },
  ];
  const projectSkills = join(WF_ROOT, "projects", workspace, "skills");
  const agentSkills = join(WF_ROOT, "agents", workspace, "skills");
  if (existsSync(projectSkills)) roots.push({ dir: projectSkills, label: "project" });
  if (existsSync(agentSkills)) roots.push({ dir: agentSkills, label: "agent" });
  return roots;
}

// 兼容旧调用面：只要目录清单
export function skillRoots(workspace = getCurrentWorkspace()): string[] {
  return skillRootEntries(workspace).map((x) => x.dir);
}

// F2-3：SKILL.md 解析健壮化——frontmatter 围栏、缩进/引号、CRLF、缺 description 兜底（取首个标题）
export function parseSkillMd(raw: string): { description: string } {
  const text = raw.replace(/\r\n?/g, "\n");
  const m = /^[ \t]*description:[ \t]*(.+?)[ \t]*$/m.exec(text);
  let desc = (m?.[1] ?? "").replace(/^["'`]|["'`]$/g, "").trim();
  if (/^[>|][+-]?\s*$/.test(desc)) {
    // YAML 块标量（> 或 |）：取后续缩进行拼为一行（SKILL.md 描述多行写的场景）
    const lines = text.split("\n");
    const idx = lines.findIndex((l) => /^[ \t]*description:[ \t]*[>|][+-]?\s*$/.test(l));
    const parts: string[] = [];
    for (let i = idx + 1; i < lines.length; i++) {
      const l = lines[i];
      if (/^[ \t]+\S/.test(l)) parts.push(l.trim());
      else if (l.trim() === "") continue;
      else break;
    }
    desc = parts.join(" ").replace(/^["'`]|["'`]$/g, "").trim();
  }
  if (!desc) {
    // 缺 description 兜底：取首个 #/##/### 标题（Skill 生成器常写标题不写 description）
    const h = /^#{1,3}[ \t]+(.+?)[ \t]*$/m.exec(text);
    desc = (h?.[1] ?? "").trim();
  }
  return { description: desc.slice(0, 120) };
}

export interface SkillInfo { name: string; description: string; enabled: boolean; path: string; source: SkillRootEntry["label"]; shadowed: boolean }

// F3（PLAN-MODULE-FIX / BATCH-EXEC 任务 2.3）：SKILL.md 解析结果按文件 stat 缓存——runRole 每次召唤都调
// loadSkillsList，此前每次全量重读重解析；解析结果只随文件内容变化，以 (mtimeMs, size) 为变更信号即可。
// key=SKILL.md 绝对路径：多技能根互不串扰；同名技能（不同根）各自独立缓存条目。
// 只缓存 description 解析——enabled/shadowed 依赖 roots 顺序与 workspace 配置，仍每次装配时重算，语义不变。
interface SkillParseCacheEntry { mtimeMs: number; size: number; description: string }
const parseCache = new Map<string, SkillParseCacheEntry>();
const cacheCounters = { hits: 0, parses: 0 };

/** 缓存命中/解析计数（测试与运行期观测用）：hits=命中次数，parses=实际读文件+解析次数 */
export function skillsCacheStats(): { hits: number; parses: number; entries: number } {
  return { hits: cacheCounters.hits, parses: cacheCounters.parses, entries: parseCache.size };
}

/** 清空解析缓存与计数（测试用；运行期无需——增删改由 stat 校验自然刷新） */
export function clearSkillsParseCache() {
  parseCache.clear();
  cacheCounters.hits = 0;
  cacheCounters.parses = 0;
}

/** 删除技能后显式失效该条目的解析缓存（键=旧 SKILL.md 绝对路径；移走后 stat 永不命中，显式删防 map 只增不减） */
export function invalidateSkillParseCache(skillDir: string): void {
  parseCache.delete(join(skillDir, "SKILL.md"));
}

// 技能回收站根：DELETE /skills 把技能目录移到 ~/.pi/trash/skills/<yyyyMMdd-HHmmss>-<source>-<name>/（可恢复，不硬删）。
// 惰性读 env（PI_SKILLS_TRASH_DIR）：测试在模块加载后设值也能生效，回收断言全部落在临时目录。
export function skillsTrashRoot(): string {
  return process.env.PI_SKILLS_TRASH_DIR ?? join(homedir(), ".pi", "trash", "skills");
}

// 缓存读取：命中（mtimeMs+size 均未变）不读文件；未命中或已变更才读+解析并回填。坏文件按无描述（不缓存，下次重试）
function resolveSkillDescription(md: string): string {
  try {
    const st = statSync(md);
    const cached = parseCache.get(md);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      cacheCounters.hits++;
      return cached.description;
    }
    const description = parseSkillMd(readFileSync(md, "utf8")).description;
    parseCache.set(md, { mtimeMs: st.mtimeMs, size: st.size, description });
    cacheCounters.parses++;
    return description;
  } catch { /* stat/读/解析失败：坏文件按无描述 */
    return "";
  }
}


// roots 参数仅供单测注入临时目录；生产路径一律 skillRootEntries(workspace)
export function loadSkillsList(workspace = getCurrentWorkspace(), roots: SkillRootEntry[] = skillRootEntries(workspace)): SkillInfo[] {
  const cfg = readWorkspaceSkills(workspaceConfigFile(workspace));
  const eff = new Map<string, SkillInfo>(); // 每个名字的生效条目（后根覆盖前根，对齐旧行为）
  const out: SkillInfo[] = [];
  for (const { dir, label } of roots) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const md = join(dir, name, "SKILL.md");
      if (!existsSync(md)) continue;
      const description = resolveSkillDescription(md);
      const prev = eff.get(name);
      if (prev) prev.shadowed = true; // 先出现者被后根同名遮蔽（注入语义：后根生效）
      const info: SkillInfo = { name, description, enabled: !cfg.disabled.includes(name), path: join(dir, name), source: label, shadowed: false };
      eff.set(name, info);
      out.push(info);
    }
  }
  return out;
}

// workspace.json: {"skills": {"disabled": ["log-routing"]}}
export function readWorkspaceSkills(file = workspaceConfigFile(getCurrentWorkspace())): { disabled: string[] } {
  try { return { disabled: (JSON.parse(readFileSync(file, "utf8")).skills?.disabled ?? []) }; } catch { return { disabled: [] }; }
}
export function writeWorkspaceSkills(file: string, disabled: string[]) {
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  cfg.skills = { disabled };
  writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
}
