// admin-secrets.ts — D-2 凭据保险箱路由：团队凭据（admin 读写）+ 我的凭据（member 读写自己 scope）。
//   值只写不回读（列表脱敏回显）；AES-256-GCM 加密存 SQLite secrets 表。
//   删除统一走 POST /…/delete + body（避开 kernel 动态路由注册）。
import { currentOperator } from "../core/auth";
import { getUserByName } from "../core/user-store";
import {
  deleteSecret, listSecrets, SECRET_KINDS, setSecret, type SecretKind,
} from "../core/secret-store";
import type { RouteTable } from "./types";

const forbidden = () => Response.json({ error: "仅管理员可操作" }, { status: 403 });

const myRole = (): "admin" | "member" | "viewer" | null => {
  const op = currentOperator();
  return op && op !== "legacy" ? getUserByName(op)?.role ?? null : null;
};
const myId = (): string | null => {
  const op = currentOperator();
  return op && op !== "legacy" ? getUserByName(op)?.id ?? null : null;
};
const isKind = (k: unknown): k is SecretKind => typeof k === "string" && (SECRET_KINDS as readonly string[]).includes(k);
const kindQuery = (req: Request): SecretKind | undefined => {
  const k = new URL(req.url).searchParams.get("kind");
  return isKind(k) ? k : undefined;
};

export const secretRoutes = (): RouteTable => ({
  "GET /admin/secrets": (req) => {
    if (myRole() !== "admin") return forbidden();
    return Response.json({ secrets: listSecrets("team", { kind: kindQuery(req) }) });
  },
  "POST /admin/secrets": async (req) => {
    if (myRole() !== "admin") return forbidden();
    const body = await req.json().catch(() => ({} as any));
    if (!isKind(body?.kind) || !body.key || typeof body.value !== "string") {
      return Response.json({ error: `kind/key/value 必填（kind 合法：${SECRET_KINDS.join("|")}）` }, { status: 400 });
    }
    setSecret({ scope: "team", kind: body.kind, key: String(body.key), value: String(body.value), updatedBy: currentOperator() });
    return Response.json({ ok: true });
  },
  "POST /admin/secrets/delete": async (req) => {
    if (myRole() !== "admin") return forbidden();
    const body = await req.json().catch(() => ({} as any));
    if (!isKind(body?.kind) || !body.key) return Response.json({ error: "kind/key 必填" }, { status: 400 });
    return Response.json(deleteSecret("team", body.kind, String(body.key)));
  },

  "GET /my/secrets": (req) => {
    const role = myRole();
    if (!role || role === "viewer") return forbidden();
    const uid = myId();
    if (!uid) return forbidden();
    return Response.json({ secrets: listSecrets("user", { ownerId: uid, kind: kindQuery(req) }) });
  },
  "POST /my/secrets": async (req) => {
    const role = myRole();
    if (!role || role === "viewer") return forbidden();
    const uid = myId();
    if (!uid) return forbidden();
    const body = await req.json().catch(() => ({} as any));
    if (!isKind(body?.kind) || !body.key || typeof body.value !== "string") {
      return Response.json({ error: "kind/key/value 必填" }, { status: 400 });
    }
    setSecret({ scope: "user", kind: body.kind, key: String(body.key), value: String(body.value), ownerId: uid, updatedBy: currentOperator() });
    return Response.json({ ok: true });
  },
  "POST /my/secrets/delete": async (req) => {
    const role = myRole();
    if (!role || role === "viewer") return forbidden();
    const uid = myId();
    if (!uid) return forbidden();
    const body = await req.json().catch(() => ({} as any));
    if (!isKind(body?.kind) || !body.key) return Response.json({ error: "kind/key 必填" }, { status: 400 });
    return Response.json(deleteSecret("user", body.kind, String(body.key), { ownerId: uid }));
  },
});
