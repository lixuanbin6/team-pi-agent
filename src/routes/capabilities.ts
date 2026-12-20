// capabilities.ts — G-T1 能力矩阵只读路由
//   GET /capabilities  能力矩阵：能力名 × 读写边界 × 接缝归属 × 授权角色（从 roles.json 反查 join）× 护栏说明
//                      未注册但被 roles.json 引用的能力标 registered:false（常态化审计视角：谁没登记一眼可见）
// 纯只读：不写任何状态；授权关系永远以 roles.json 为唯一真源，这里只 join 展示。
import { loadCapabilities, type CapabilityRegistry } from "../core/capabilities";
import { ROLES } from "../core/workflow";
import type { RouteTable } from "./types";

export interface CapabilitiesRouteDeps {
  /** 注册表读取（缺省 loadCapabilities；单测注入替身，不依赖真实 capabilities.json） */
  registry?: () => CapabilityRegistry | null;
}

export const capabilitiesRoutes = (d: CapabilitiesRouteDeps = {}): RouteTable => ({
  "GET /capabilities": () => {
    const reg = (d.registry ?? loadCapabilities)();
    // roles.json 反查：能力 → 授权角色列表（授权真源在 roles.json，这里只 join）。
    // tools 条目兼容两种形态：字符串（"bash"）与对象（{ name, ask }——工具级确认标记），统一归一到能力名。
    const rolesByCap = new Map<string, string[]>();
    for (const [roleId, rc] of Object.entries(ROLES as Record<string, { tools?: Array<string | { name?: string }>; displayName?: string }>)) {
      for (const tool of rc.tools ?? []) {
        const name = typeof tool === "string" ? tool : String((tool as { name?: unknown })?.name ?? "").trim();
        if (!name) continue;
        const list = rolesByCap.get(name) ?? [];
        list.push(rc.displayName ? `${roleId}(${rc.displayName})` : roleId);
        rolesByCap.set(name, list);
      }
    }
    const allCaps = [...new Set([...Object.keys(reg ?? {}), ...rolesByCap.keys()])].sort();
    const matrix = allCaps.map((name) => {
      const meta = reg?.[name];
      const roles = (rolesByCap.get(name) ?? []).sort();
      return {
        name,
        registered: Boolean(meta),
        boundary: meta?.boundary ?? null,
        exec: meta?.exec ?? "cloud", // 模式 C H1：执行位置（未声明 = cloud，向后兼容）
        seam: meta?.seam ?? null,
        guard: meta?.guard ?? null,
        note: meta?.note ?? null,
        roles,
      };
    });
    return Response.json({
      generatedAt: new Date().toISOString(),
      registeredCount: matrix.filter((m) => m.registered).length,
      unregistered: matrix.filter((m) => !m.registered).map((m) => m.name),
      capabilities: matrix,
    });
  },
});
