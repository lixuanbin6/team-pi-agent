// mem0-wiring.ts — 项目记忆装配（memCfg 便捷封装；真正的 mem0 客户端在 ../memory）
import { memCfgOf, type MemCfg } from "../memory";
import { MEMORY_GLOBAL_FILE } from "./paths";
import { workspaceConfigFile, workspaceFile, getCurrentWorkspace } from "./workspace";

export const memCfgFor = (wFile: string): MemCfg | null => memCfgOf(MEMORY_GLOBAL_FILE, wFile);
export const memCfgCurrent = (): MemCfg | null => memCfgOf(MEMORY_GLOBAL_FILE, workspaceFile());
