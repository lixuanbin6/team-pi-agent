// lib.ts — App 与组件共享的小工具/类型（Task 4 拆分落地）
import { api } from "./api";
import type { Stage } from "./model";

export type ToastLevel = "info" | "warn" | "error";
export type ToastAction = { label: string; run: () => void };
export interface Toast { id: number; level: ToastLevel; text: string; expanded: boolean; action?: ToastAction }

// 模型偶尔把系统注入的记忆块原样复述——渲染前剥离
export const stripMemoryBlock = (s: string) => s.replace(/<memory-context>[\s\S]*?<\/memory-context>/g, "").trim();

// ---- C3: apiSafe——失败可见（onError）；后台轮询用 { silent: true }（断连由 C8 横幅提示，避免 toast 刷屏）----
export function apiSafe<T = unknown>(url: string, body?: unknown, opts?: { onError?: (m: string) => void; silent?: boolean }): Promise<T | null> {
  return api<T>(url, body).catch((e: any) => { if (!opts?.silent) opts?.onError?.(String(e?.message ?? e)); return null; });
}

export const home = ""; // ponytail: 浏览器拿不到 homedir，初始目录由 kernel /projects/scan 决定（不传 root 参数）

export const STAGE_NAME: Record<Stage, string> = { picked: "需求分析", confirmed: "已确认", developing: "开发中", done: "审查通过", cased: "已生成 Case", testing: "接口测试", deployed: "已部署" };

export const relativeAge = (at?: string) => {
  const ms = Date.now() - (Date.parse(at ?? "") || Date.now());
  const days = Math.floor(ms / 86400000);
  if (days > 0) return `${days}天`;
  const hours = Math.floor(ms / 3600000);
  if (hours > 0) return `${hours}小时`;
  const minutes = Math.max(1, Math.floor(ms / 60000));
  return `${minutes}分钟`;
};
