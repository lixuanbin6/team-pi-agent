// v8-P3 ticket store：/state 快照 + 选中工单 + v7 并发仪表——SSE 监听用 getState() 直写，不吃 App 闭包
import { create } from "zustand";
import { api } from "../api";
import type { State } from "../ui";

export type AgentsGauge = { slots: { used: number; max: number }; waiters: number };

interface TicketStore {
  state: State;
  selected: string;
  agents: AgentsGauge | null;
  setState: (s: State) => void;
  setSelected: (id: string) => void;
  setAgents: (a: AgentsGauge | null) => void;
  pullState: () => Promise<void>; // 轻拉 /state，不动 selected（SSE done 回流用）
}

export const useTicketStore = create<TicketStore>((set) => ({
  state: { tickets: {} },
  selected: "",
  agents: null,
  setState: (state) => set({ state }),
  setSelected: (selected) => set({ selected }),
  setAgents: (agents) => set({ agents }),
  pullState: async () => {
    try { set({ state: await api<State>("/state") }); } catch { /* C3 静默 */ }
  },
}));
