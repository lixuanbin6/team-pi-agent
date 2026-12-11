// v8-P3 ui store：页签/侧栏/快捷键卡——原 App.tsx useState 迁入；AppContext 仍聚合成 useApp() 旧签名
// U3：设置中心聚合——tab 收敛 4 页；设置分区 settingsSec 独立存储；旧 hash（#/providers 等）映射为 设置+分区
import { create } from "zustand";
import { NAV, isSettingsSection, type SettingsSection, type Tab } from "../nav";

const TAB_IDS = NAV.map((n) => n.id);
// ponytail: 初始 tab 从 URL hash 恢复——否则刷新 #/chat 会先落回 board（“刷新乱跳”之一）
// U3：旧 8 个低频页 hash（#/mcp 等）→ tab=settings + settingsSec=<旧页>，深链/书签不失效
const tabFromHash = (): { tab: Tab; sec?: SettingsSection } => {
  const h = location.hash.replace(/^#\/?/, "").split("?")[0]; // 剥 query（#/convs?open=… 深链）
  if (TAB_IDS.includes(h as Tab)) return { tab: h as Tab };
  if (isSettingsSection(h)) return { tab: "settings", sec: h };
  return { tab: "board" };
};

const initial = tabFromHash();

interface UiStore {
  tab: Tab;
  settingsSec: SettingsSection;
  sidebarCollapsed: boolean;
  kbdHelp: boolean;
  setTab: (t: Tab) => void;
  setSettingsSec: (s: SettingsSection) => void;
  setSidebarCollapsed: (v: boolean) => void;
  setKbdHelp: (v: boolean | ((n: boolean) => boolean)) => void;
}

export const useUi = create<UiStore>((set) => ({
  tab: initial.tab,
  settingsSec: initial.sec ?? "plugins", // 深链旧页时直接落到对应分区；默认插件（左栏首项，供应链闸门入口）
  sidebarCollapsed: localStorage.getItem("pi:sidebar-collapsed") === "1",
  kbdHelp: false,
  setTab: (tab) => set({ tab }),
  setSettingsSec: (settingsSec) => set({ settingsSec }),
  setSidebarCollapsed: (sidebarCollapsed) => {
    localStorage.setItem("pi:sidebar-collapsed", sidebarCollapsed ? "1" : "0");
    set({ sidebarCollapsed });
  },
  setKbdHelp: (v) => set((s) => ({ kbdHelp: typeof v === "function" ? v(s.kbdHelp) : v })),
}));
