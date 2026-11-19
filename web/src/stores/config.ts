// v8-P3 config store：角色表 / 工作区 / 首次使用横幅——App 全局配置切片
import { create } from "zustand";
import type { Role, Workspace } from "../ui";

interface ConfigStore {
  roles: Record<string, Role>;
  ws: Workspace;
  needSetup: boolean;
  setRoles: (r: Record<string, Role>) => void;
  setWs: (w: Workspace) => void;
  setNeedSetup: (v: boolean) => void;
}

export const useConfigStore = create<ConfigStore>((set) => ({
  roles: {},
  ws: { current: "", list: [] },
  needSetup: false,
  setRoles: (roles) => set({ roles }),
  setWs: (ws) => set({ ws }),
  setNeedSetup: (needSetup) => set({ needSetup }),
}));
