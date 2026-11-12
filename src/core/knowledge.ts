// knowledge.ts — 知识库索引与文件读取（knowledge/_index.md + repo docs，防目录穿越）
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, resolve as pathResolve } from "node:path";
import { WF_ROOT } from "./paths";
import { workspaceConfigFile, getCurrentWorkspace } from "./workspace";

export const knowledgeRepoBase = (): string => {
  try {
    const cfg = JSON.parse(readFileSync(workspaceConfigFile(getCurrentWorkspace()), "utf8"));
    if (cfg.path && existsSync(cfg.path)) return cfg.path;
  } catch {}
  return join(WF_ROOT, "projects", getCurrentWorkspace(), "repo");
};

export const knowledgeIndexFile = (workspace = getCurrentWorkspace()) =>
  join(WF_ROOT, "projects", workspace, "knowledge", "_index.md");
