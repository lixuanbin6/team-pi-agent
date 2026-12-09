// auth.ts — TEAM-DEPLOY A1 前端：token 会话（localStorage 持久化）+ 401 全局拦截状态。
// 身份真源在服务端（operators.json + timing-safe 比对），前端只管「带上什么 token」与「被踢回登录页」。
// TEAM_PI_AUTH=off（或 bootstrap 未配 operators.json）时服务端永不 401 → authRequired 恒 false → 登录页不出现。
import { create } from "zustand";

const NAME_KEY = "pi:auth-name";
const TOKEN_KEY = "pi:auth-token";

export const authName = (): string => localStorage.getItem(NAME_KEY) ?? "";
export const authToken = (): string => localStorage.getItem(TOKEN_KEY) ?? "";

/** A1：任一 API 回 401 时 api() 派发的全局事件名（App 监听 → 登录页）；显式导出避免魔法字符串漂移 */
export const UNAUTHORIZED_EVENT = "pi:unauthorized";

interface AuthStore {
  operator: string; // 登录名（顶栏身份显示）；空 = 单人模式（鉴权关/legacy）
  authRequired: boolean; // 服务端本会话曾回 401 → 需要登录
  setAuthRequired: (v: boolean) => void;
  login: (name: string, token: string) => void; // 持久化 + 更新状态（请求由 LoginPage 发）
  logout: () => void; // 清凭据并要求重新登录
}

export const useAuth = create<AuthStore>((set) => ({
  operator: authName(),
  authRequired: false,
  setAuthRequired: (authRequired) => set({ authRequired }),
  login: (name, token) => {
    localStorage.setItem(NAME_KEY, name);
    localStorage.setItem(TOKEN_KEY, token);
    set({ operator: name, authRequired: false });
  },
  logout: () => {
    localStorage.removeItem(NAME_KEY);
    localStorage.removeItem(TOKEN_KEY);
    set({ operator: "", authRequired: true });
  },
}));
