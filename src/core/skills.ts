// skills.ts — 技能扫描（四根：用户级 + _shared + 项目 + agent；漏根=「生成了但 UI 不显示」）
import { readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_DIR, WF_ROOT } from "./paths";
import { workspaceConfigFile, getCurrentWorkspace } from "./workspace";

export function skillRoots(workspace = getCurrentWorkspace()): string[] {
  // ponytail: 用户级 ~/.pi/agent/skills 也算（Skill 生成器落这里；与 git-worktree-flow 等并列）
  const roots = [join(AGENT_DIR, "skills"), join(WF_ROOT, "_shared", "skills")];
  const projectSkills = join(WF_ROOT, "projects", workspace, "skills");
  const agentSkills = join(WF_ROOT, "agents", workspace, "skills");
  if (existsSync(projectSkills)) roots.push(projectSkills);
  if (existsSync(agentSkills)) roots.push(agentSkills);
  return roots;
}

export function loadSkillsList(workspace = getCurrentWorkspace()) {
  const cfg = readWorkspaceSkills(workspaceConfigFile(workspace));
  const found = new Map<string, { name: string; description: string; enabled: boolean; path: string }>();
  for (const dir of skillRoots(workspace)) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const md = join(dir, name, "SKILL.md");
      if (!existsSync(md)) continue;
      const m = /^description:\s*(.+)$/m.exec(readFileSync(md, "utf8"));
      found.set(name, { name, description: m?.[1]?.replace(/^["']|["']$/g, "").slice(0, 120) ?? "", enabled: !cfg.disabled.includes(name), path: join(dir, name) });
    }
  }
  return [...found.values()];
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
