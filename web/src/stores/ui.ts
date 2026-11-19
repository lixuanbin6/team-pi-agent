// v8-P3 ui store：页签/侧栏/快捷键卡——原 App.tsx useState 迁入；AppContext 仍聚合成 useApp() 旧签名
import { create } from "zustand";
import { NAV, type Tab } from "../nav";

const TAB_IDS = NAV.map((n) => n.id);
// ponytail: 初始 tab 从 URL hash 恢复——否则刷新 #/chat 会先落回 board（“刷新乱跳”之一）
const tabFromHash = (): Tab => {
  const h = location.hash.replace(/^#\/?/, "").split("?")[0] as Tab; // 剥 query（#/convs?open=… 深链）
  return TAB_IDS.includes(h) ? h : "board";
};

interface UiStore {
  tab: Tab;
  sidebarCollapsed: boolean;
  kbdHelp: boolean;
  setTab: (t: Tab) => void;
  setSidebarCollapsed: (v: boolean) => void;
  setKbdHelp: (v: boolean | ((n: boolean) => boolean)) => void;
}

export const useUi = create<UiStore>((set) => ({
  tab: tabFromHash(),
  sidebarCollapsed: localStorage.getItem("pi:sidebar-collapsed") === "1",
  kbdHelp: false,
  setTab: (tab) => set({ tab }),
  setSidebarCollapsed: (sidebarCollapsed) => {
    localStorage.setItem("pi:sidebar-collapsed", sidebarCollapsed ? "1" : "0");
    set({ sidebarCollapsed });
  },
  setKbdHelp: (v) => set((s) => ({ kbdHelp: typeof v === "function" ? v(s.kbdHelp) : v })),
}));
