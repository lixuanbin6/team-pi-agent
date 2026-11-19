// v8-P3 chat store：跨组件的对话运行时（per-key 生成态 / SSE 断线）——Chat 内部细粒度流式态仍在组件里
import { create } from "zustand";

interface ChatStore {
  busyMap: Record<string, boolean>;
  sseDown: boolean;
  setBusyKey: (key: string, busy: boolean) => void;
  setSseDown: (v: boolean) => void;
}

export const useChatStore = create<ChatStore>((set) => ({
  busyMap: {},
  sseDown: false,
  setBusyKey: (key, busy) => set((s) => ({ busyMap: { ...s.busyMap, [key]: busy } })),
  setSseDown: (sseDown) => set({ sseDown }),
}));
