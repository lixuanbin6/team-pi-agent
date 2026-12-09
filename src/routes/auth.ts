// auth.ts — TEAM-DEPLOY A1：登录接口（POST /auth/login {name, token} → {ok, name}；前端存 localStorage 后
// 所有请求带 Authorization: Bearer <token>）。校验在 core/auth（timing-safe 比对 operators.json）。
import { verifyLogin } from "../core/auth";
import { audit } from "../core/audit";
import type { RouteTable } from "./types";

export const authRoutes = (): RouteTable => ({
  "POST /auth/login": async (req) => {
    const { name, token } = await req.json().catch(() => ({ name: "", token: "" }));
    if (!name || !token) return Response.json({ error: "name 与 token 必填" }, { status: 400 });
    if (!verifyLogin(String(name), String(token))) {
      audit("anonymous", "login.fail", String(name).slice(0, 64)); // 失败也留痕（来源排查），不记 token
      return Response.json({ error: "用户名或 token 不正确" }, { status: 401 });
    }
    audit(String(name), "login.ok", String(name));
    return Response.json({ ok: true, name: String(name) });
  },
});
