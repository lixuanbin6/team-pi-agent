// skills.ts — 技能扫描（四根：用户级 + _shared + 项目 + agent；漏根=「生成了但 UI 不显示」）
// F2-3：同名遮蔽显式化——后根覆盖前根（注入语义不变），先出现的同名条目标 shadowed:true
// （仍列出供 UI 展示来源，但 agent.ts 注入时过滤掉）；每条带 source 根标签 + path。
import { readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
      let description = "";
      try { description = parseSkillMd(readFileSync(md, "utf8")).description; } catch { /* 坏文件按无描述 */ }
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
