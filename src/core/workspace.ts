// workspace.ts — 工作区（projects/*/{repo,worktrees,knowledge} + agents/*）
// 目录即工作区，workspace.json 存在即合法
import { readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT, WS_CURRENT_FILE } from "./paths";

export function listWorkspaces(root: string = WF_ROOT): { name: string; kind: "project" | "agent" }[] {
  const out: { name: string; kind: "project" | "agent" }[] = [];
  for (const kind of ["projects", "agents"] as const) {
    const dir = join(root, kind);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".")) continue; // .DS_Store 等隐藏文件不是工作区（曾冒充「智能体 · .DS_Store」出现在列表里）
      if (existsSync(join(dir, name, "workspace.json")) || kind === "agents") out.push({ name, kind: kind === "projects" ? "project" : "agent" });
    }
  }
  return out;
}

// 上次工作区持久化；首次无记录时选第一个项目，而不是写死某个项目名
export function initialWorkspace(): string {
  const names = listWorkspaces();
  try { const last = readFileSync(WS_CURRENT_FILE, "utf8").trim(); if (last && names.some((w) => w.name === last)) return last; } catch {}
  return names.find((w) => w.kind === "project")?.name ?? "default";
}

// ponytail: currentWorkspace 是进程级单选——读多写少，直接这里持有（原来 kernel.ts 的 let 平移）
let currentWorkspace = "";
export const getCurrentWorkspace = () => currentWorkspace;
export const setCurrentWorkspace = (name: string) => { currentWorkspace = name; };
export const workspaceFile = () => workspaceConfigFile(currentWorkspace);

export function selectWorkspace(name: string) {
  currentWorkspace = name;
  writeFileSync(WS_CURRENT_FILE, `${name}\n`);
}

export const workspaceConfigFile = (name: string) => {
  const project = join(WF_ROOT, "projects", name, "workspace.json");
  return existsSync(project) ? project : join(WF_ROOT, "agents", name, "workspace.json");
};
