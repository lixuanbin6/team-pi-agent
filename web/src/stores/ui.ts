// v8-P3 ui store：页签/侧栏/快捷键卡——原 App.tsx useState 迁入；AppContext 仍聚合成 useApp() 旧签名
import { create } from "zustand";
import type { Tab } from "../nav";

interface UiStore {
  tab: Tab;
  sidebarCollapsed: boolean;
  kbdHelp: boolean;
  setTab: (t: Tab) => void;
  setSidebarCollapsed: (v: boolean) => void;
  setKbdHelp: (v: boolean | ((n: boolean) => boolean)) => void;
}

export const useUi = create<UiStore>((set) => ({
  tab: "board",
  sidebarCollapsed: localStorage.getItem("pi:sidebar-collapsed") === "1",
  kbdHelp: false,
  setTab: (tab) => set({ tab }),
  setSidebarCollapsed: (sidebarCollapsed) => {
    localStorage.setItem("pi:sidebar-collapsed", sidebarCollapsed ? "1" : "0");
    set({ sidebarCollapsed });
  },
  setKbdHelp: (v) => set((s) => ({ kbdHelp: typeof v === "function" ? v(s.kbdHelp) : v })),
}));
