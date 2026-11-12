// AppContext.tsx — P1-b：state/roles/project/selected/busyList/refresh/onError 七项穿透收编
// 原 Board/Chat 各接 7-9 个 props 层层透传；组件内 const {...} = useApp() 解构，函数体零改动
import { createContext, useContext } from "react";
import type { State, Role } from "../ui";
import type { Ticket } from "../model";
import type { ToastAction, ToastLevel } from "../lib";

export interface AppCtx {
  state: State;
  roles: Record<string, Role>;
  project: string;
  selected: string;
  onSelect: (id: string) => void;
  busyList: string[];
  onRefresh: () => Promise<unknown>; // refresh 别名（组件原 props 名，解构零改动；无参形态兼容 then(onRefresh)）
  tickets: Record<string, Ticket>; // state.tickets 别名
  onSelectTicket: (id: string) => void; // onSelect 别名
  refresh: (reset?: boolean) => Promise<unknown>;
  onError: (m: string, level?: ToastLevel, action?: ToastAction) => void;
}

export const AppContext = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
  const v = useContext(AppContext);
  if (!v) throw new Error("AppContext 未挂载（组件须在 <AppContext.Provider> 内使用）");
  return v;
}
