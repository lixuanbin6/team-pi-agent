import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { isAbsolute, join as pathJoin } from "node:path";

export interface McpConnector { name: string; path: string; enabled: boolean; env?: string; testUrl?: string }
type WorkspaceConfig = { mcp?: McpConnector[]; [key: string]: unknown };

// path 支持相对 pi-workflows 根（团队分发），绝对路径继续兼容
export const resolvePath = (wfRoot: string, p: string) => isAbsolute(p) ? p : pathJoin(wfRoot, p);

const read = (file: string): WorkspaceConfig => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } };
export const listMcp = (file: string): McpConnector[] => read(file).mcp ?? [];

export function toggleMcp(file: string, name: string, enabled: boolean): McpConnector {
  const config = read(file);
  const connector = config.mcp?.find((x) => x.name === name);
  if (!connector) throw new Error(`未知 MCP ${name}`);
  connector.enabled = enabled;
  // F2-6：临时文件 + rename 原子写——写中途 kill 不留半截 workspace.json（半截 JSON 会让所有读配置的路径全灭，直到手动修复）
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n");
  renameSync(tmp, file);
  return connector;
}
