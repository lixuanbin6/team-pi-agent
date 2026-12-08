// v8-P3 ticket store：/state 快照 + 选中工单 + v7 并发仪表——SSE 监听用 getState() 直写，不吃 App 闭包
import { create } from "zustand";
import { api } from "../api";
import type { State } from "../ui";

export type AgentsGauge = { slots: { used: number; max: number }; waiters: number };

interface TicketStore {
  state: State;
  loaded: boolean; // 任务1：首拉完成标志——完成前列表/看板显示加载态，不闪「暂无工单」
  loadError: string | null; // 任务1：首拉失败提示（展示错误而非空态）；后续刷新成功即清除
  selected: string;
  agents: AgentsGauge | null;
  setState: (s: State) => void;
  setLoaded: (v: boolean) => void;
  setLoadError: (v: string | null) => void;
  setSelected: (id: string) => void;
  setAgents: (a: AgentsGauge | null) => void;
  pullState: () => Promise<void>; // 轻拉 /state，不动 selected（SSE done 回流用）
}

export const useTicketStore = create<TicketStore>((set) => ({
  state: { tickets: {} },
  loaded: false,
  loadError: null,
  setLoaded: (loaded) => set({ loaded }),
  setLoadError: (loadError) => set({ loadError }),
  selected: "",
  agents: null,
  setState: (state) => set({ state }),
  setSelected: (selected) => set({ selected }),
  setAgents: (agents) => set({ agents }),
  pullState: async () => {
    try { set({ state: await api<State>("/state") }); } catch { /* C3 静默 */ }
  },
}));
