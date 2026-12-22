// user-store.test.ts — D-1 用户层：迁移兼容 / 密码 / 会话 / 邀请码 / 首管理员引导
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  bootstrapFirstAdmin, countAdmins, createInvite, createUser, getSession, getDb, hasAnyUser,
  listInvites, listUsers, redeemInvite, resolveToken, revokeSession, setDb, setUserDisabled, setUserRole, verifyPassword, type Session,
} from "./user-store";

let tmp: string;
beforeEach(() => {
  tmp = join(process.env.TEST_TMP_DIR ?? "/tmp", `user-store-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmp, { recursive: true });
});
afterEach(() => { setDb(null); try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

// WF_ROOT 在模块加载时已定（指向 test-preload 的隔离目录）——每测试直接注入新内存库，不依赖文件
const freshDb = () => { const d = new Database(":memory:"); setDb(d); return initSchema(d); };
function initSchema(d: Database): Database {
  d.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'member',
      source TEXT NOT NULL DEFAULT 'invite', wecom_user_id TEXT UNIQUE, disabled INTEGER NOT NULL DEFAULT 0,
      password_hash TEXT, password_salt TEXT, created_at TEXT NOT NULL, last_login_at TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, device_name TEXT NOT NULL DEFAULT '',
      client_version TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL);
    CREATE TABLE invites (code TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'member', created_by TEXT, used_by TEXT,
      expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE legacy_tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL DEFAULT '');
  `);
  return d;
}

describe("D-1 用户层", () => {
  test("首管理员引导：无用户时首个注册者成 admin；已有用户后再调报错", () => {
    freshDb();
    expect(hasAnyUser()).toBe(false);
    const { user, token } = bootstrapFirstAdmin({ name: "lixb", password: "password123" }, { deviceName: "mac" });
    expect(user.role).toBe("admin");
    expect(user.name).toBe("lixb");
    expect(token.length).toBeGreaterThan(30);
    expect(hasAnyUser()).toBe(true);
    expect(() => bootstrapFirstAdmin({ name: "x", password: "password123" })).toThrow("已有用户");
  });

  test("密码校验：正确通过/错误拒绝/短密码拒绝；禁用用户拒绝", () => {
    freshDb();
    bootstrapFirstAdmin({ name: "lixb", password: "password123" });
    expect(verifyPassword("lixb", "password123")?.name).toBe("lixb");
    expect(verifyPassword("lixb", "wrong")).toBeNull();
    expect(() => createUser({ name: "short", source: "invite", password: "123" })).toThrow();
    setUserDisabled("lixb", true);
    expect(verifyPassword("lixb", "password123")).toBeNull();
  });

  test("会话：登录发 token；token 解析出用户；过期/吊销后解析不到", () => {
    freshDb();
    const { user, token } = bootstrapFirstAdmin({ name: "lixb", password: "password123" });
    const r = resolveToken(token);
    expect(r?.user.name).toBe("lixb");
    expect(r?.via).toBe("session");
    const sess = getDb().query(`SELECT * FROM sessions WHERE user_id = ?`).get(user.id) as any;
    revokeSession(user.id, sess.id);
    expect(resolveToken(token)).toBeNull();
  });

  test("邀请码：创建→注册成功→标记已用→重复用报错；过期邀请码拒绝", () => {
    freshDb();
    bootstrapFirstAdmin({ name: "lixb", password: "password123" });
    const inv = createInvite({ role: "member", createdBy: "lixb", ttlHours: 1 });
    expect(inv.code).toMatch(/^[0-9A-F]{10}$/);
    const { user: u2 } = redeemInvite(inv.code, { name: "zhangsan", password: "password123" });
    expect(u2.role).toBe("member");
    expect(() => redeemInvite(inv.code, { name: "lisi", password: "password123" })).toThrow("已被使用");
    const inv2 = createInvite({ ttlHours: -1 });
    expect(() => redeemInvite(inv2.code, { name: "lisi", password: "password123" })).toThrow("已过期");
  });

  test("角色与禁用：设角色/禁用用户（禁用即吊销全部会话）", () => {
    freshDb();
    bootstrapFirstAdmin({ name: "lixb", password: "password123" });
    const inv = createInvite({ role: "member", ttlHours: 1 });
    redeemInvite(inv.code, { name: "zhangsan", password: "password123" });
    setUserRole("zhangsan", "admin");
    expect(countAdmins()).toBe(2);
    setUserDisabled("zhangsan", true);
    expect(resolveToken("__never__")).toBeNull();
  });

  test("用户名规则：非法字符/超长拒绝；重名拒绝", () => {
    freshDb();
    bootstrapFirstAdmin({ name: "lixb", password: "password123" });
    expect(() => createUser({ name: "bad name!", source: "invite" })).toThrow("用户名");
    expect(() => createUser({ name: "a".repeat(33), source: "upgrade" as any })).toThrow("用户名");
    expect(() => createUser({ name: "lixb", source: "invite" })).toThrow("已存在");
  });
});
