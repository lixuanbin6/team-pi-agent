// auth.ts — 鉴权路由：登录（密码/老 token 双轨）+ 邀请码注册 + 首管理员引导 + 当前用户信息。
// D-1 用户层：会话 token 由 user-store 签发（30 天），前端存 localStorage 后所有请求带 Bearer（兼容不变）。
import { audit } from "../core/audit";
import { currentOperator, verifyLogin } from "../core/auth";
import {
  bootstrapFirstAdmin, createSession, getUserByName, hasAnyUser, redeemInvite, resolveToken, verifyPassword,
} from "../core/user-store";
import type { RouteTable } from "./types";

/** 从请求提取客户端元信息（会话审计用） */
const clientMeta = (req: Request) => ({
  deviceName: req.headers.get("user-agent")?.slice(0, 80) ?? "",
  clientVersion: req.headers.get("x-client-version")?.slice(0, 32) ?? "",
});

export const authRoutes = (): RouteTable => ({
  // 登录：优先用户名+密码（D-1 用户层）；兼容老 name+token 双因子（operators.json 迁移期，零中断）
  "POST /auth/login": async (req) => {
    const { name, token, password } = await req.json().catch(() => ({ name: "", token: "", password: "" }));
    if (!name) return Response.json({ error: "name 必填" }, { status: 400 });
    const credential = String(password ?? token ?? "");
    if (!credential) return Response.json({ error: "password（或兼容期 token）必填" }, { status: 400 });

    // 用户层密码登录
    const pwUser = verifyPassword(String(name), credential);
    if (pwUser) {
      const { token: sessionToken } = createSession(pwUser.id, clientMeta(req));
      audit(pwUser.name, "login.ok", String(name));
      return Response.json({ ok: true, name: pwUser.name, token: sessionToken, role: pwUser.role, displayName: pwUser.displayName });
    }
    // 老 token 双因子兼容（迁移期）
    if (!password && verifyLogin(String(name), String(token))) {
      audit(String(name), "login.ok", String(name));
      return Response.json({ ok: true, name: String(name) });
    }
    audit("anonymous", "login.fail", String(name).slice(0, 64)); // 失败也留痕（来源排查），不记凭据
    return Response.json({ error: "用户名或密码不正确" }, { status: 401 });
  },

  // 邀请码注册：{code, name, password, displayName?} → 建用户 + 发会话
  "POST /auth/register": async (req) => {
    const body = await req.json().catch(() => ({} as any));
    if (!body.code || !body.name || !body.password) return Response.json({ error: "code/name/password 必填" }, { status: 400 });
    try {
      const { user, token } = redeemInvite(String(body.code), {
        name: String(body.name), password: String(body.password), displayName: body.displayName ? String(body.displayName) : undefined,
      }, clientMeta(req));
      audit(user.name, "register.ok", `invite role=${user.role}`);
      return Response.json({ ok: true, name: user.name, token, role: user.role, displayName: user.displayName });
    } catch (e) {
      return Response.json({ error: (e as Error).message }, { status: 400 });
    }
  },

  // 首管理员引导：系统无任何用户时开放（等价旧 operators.json bootstrap 语义）；有用户后 404
  "POST /auth/bootstrap": async (req) => {
    if (hasAnyUser()) return Response.json({ error: "not found" }, { status: 404 });
    const body = await req.json().catch(() => ({} as any));
    if (!body.name || !body.password) return Response.json({ error: "name/password 必填" }, { status: 400 });
    try {
      const { user, token } = bootstrapFirstAdmin({ name: String(body.name), password: String(body.password), displayName: body.displayName ? String(body.displayName) : undefined }, clientMeta(req));
      audit(user.name, "bootstrap.admin", String(user.name));
      return Response.json({ ok: true, name: user.name, token, role: user.role, displayName: user.displayName });
    } catch (e) {
      return Response.json({ error: (e as Error).message }, { status: 400 });
    }
  },

  // 当前登录态：GET /auth/me（Bearer 会话 token → 用户信息；401 = 未登录/过期）
  "GET /auth/me": async (req) => {
    let token = /^Bearer\s+(.+)$/i.exec((req.headers.get("authorization") ?? "").trim())?.[1]
      ?? new URL(req.url).searchParams.get("token") ?? "";
    const r = resolveToken(token);
    if (!r) return Response.json({ error: "未登录或会话已过期" }, { status: 401 });
    return Response.json({ name: r.user.name, displayName: r.user.displayName, role: r.user.role, via: r.via });
  },

  // 兼容探测（登录页判断该走引导还是登录）：GET /auth/state
  "GET /auth/state": () => Response.json({ hasUsers: hasAnyUser(), operator: currentOperator() === "legacy" ? null : currentOperator() }),
});
