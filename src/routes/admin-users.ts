// admin-users.ts — D-1 成员管理路由（admin only）：用户 CRUD + 邀请码签发/列表。
// 权限：currentOperator() 必须 role=admin（user-store 查询）；member 一律 403。
import { currentOperator } from "../core/auth";
import { routeParam } from "./types";
import {
  countAdmins, createInvite, createUser, getDb, getUserByName, listInvites, listUsers,
  revokeAllSessions, setPassword, setUserDisabled, setUserRole,
} from "../core/user-store";
import type { RouteTable } from "./types";

const forbidden = () => Response.json({ error: "仅管理员可操作" }, { status: 403 });
const isAdmin = (): boolean => {
  const op = currentOperator();
  const u = op && op !== "legacy" ? getUserByName(op) : null;
  return u?.role === "admin";
};

export const adminUserRoutes = (): RouteTable => ({
  "GET /admin/users": () => {
    if (!isAdmin()) return forbidden();
    return Response.json({ users: listUsers().map(({ id, name, displayName, role, source, disabled, createdAt, lastLoginAt }) => ({ id, name, displayName, role, source, disabled, createdAt, lastLoginAt })) });
  },

  "POST /admin/users": async (req) => {
    if (!isAdmin()) return forbidden();
    const body = await req.json().catch(() => ({} as any));
    if (!body.name || !body.password) return Response.json({ error: "name/password 必填" }, { status: 400 });
    try {
      const u = createUser({ name: String(body.name), displayName: body.displayName ? String(body.displayName) : undefined, role: body.role === "admin" ? "admin" : "member", source: "invite", password: String(body.password) });
      return Response.json({ ok: true, name: u.name, role: u.role });
    } catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }); }
  },

  "POST /admin/users/:name/role": async (req) => {
    if (!isAdmin()) return forbidden();
    const name = routeParam(req, "name");
    const { role } = await req.json().catch(() => ({ role: "" }));
    if (!["admin", "member", "viewer"].includes(String(role))) return Response.json({ error: "role 只允许 admin|member|viewer" }, { status: 400 });
    const target = getUserByName(name);
    if (!target) return Response.json({ error: "用户不存在" }, { status: 404 });
    if (target.role === "admin" && role !== "admin" && countAdmins() <= 1) return Response.json({ error: "不能降级最后一个管理员" }, { status: 400 });
    setUserRole(name, role as "admin" | "member" | "viewer");
    return Response.json({ ok: true, name, role });
  },

  "POST /admin/users/:name/disable": async (req) => {
    if (!isAdmin()) return forbidden();
    const name = routeParam(req, "name");
    const { disabled } = await req.json().catch(() => ({ disabled: true }));
    const target = getUserByName(name);
    if (!target) return Response.json({ error: "用户不存在" }, { status: 404 });
    if (target.role === "admin" && disabled && countAdmins() <= 1) return Response.json({ error: "不能禁用最后一个管理员" }, { status: 400 });
    setUserDisabled(name, Boolean(disabled));
    if (disabled) revokeAllSessions(target.id); // 禁用即踢下线（revokeAllSessions 在 setUserDisabled 内已做，此处幂等）
    return Response.json({ ok: true, name, disabled: Boolean(disabled) });
  },

  "POST /admin/users/:name/password": async (req) => {
    if (!isAdmin()) return forbidden();
    const name = routeParam(req, "name");
    const { password } = await req.json().catch(() => ({ password: "" }));
    const target = getUserByName(name);
    if (!target) return Response.json({ error: "用户不存在" }, { status: 404 });
    try { setPassword(name, String(password)); } catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }); }
    revokeAllSessions(target.id); // 改密即踢下线
    return Response.json({ ok: true, name });
  },

  "POST /admin/invites": async (req) => {
    if (!isAdmin()) return forbidden();
    const body = await req.json().catch(() => ({} as any));
    const inv = createInvite({ role: body.role === "admin" ? "admin" : "member", createdBy: currentOperator(), ttlHours: Number(body.ttlHours) || undefined });
    return Response.json({ ok: true, code: inv.code, role: inv.role, expiresAt: inv.expiresAt });
  },

  "GET /admin/invites": () => {
    if (!isAdmin()) return forbidden();
    return Response.json({ invites: listInvites() });
  },
});
