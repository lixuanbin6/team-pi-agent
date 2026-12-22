// user-store.ts — D-1 用户层（SQLite）：替代 operators.json 的「一串 token」，建立真实用户/会话/邀请码模型。
//   设计原则：
//   · 中心唯一真相源——用户/会话/邀请码全在中心 SQLite（WF_ROOT/team-pi.db），客户端只是可替换的执行器
//   · 兼容迁移：首次启动把 operators.json 的条目迁入 users + legacy_tokens，老 token 照常可用（零感知）
//   · 密码：scrypt（Node 内置，bun 同样支持）+ 随机盐；token：32 字节随机，库里只存 sha256 摘要
//   · bun:sqlite 同步 API，内核单进程模型下无需连接池；WAL 模式应对并发读
//   · 迁移脚本可逆：users 表带 source 字段（operators.json / invite / wecom），可随时回溯
import { Database } from "bun:sqlite";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { WF_ROOT } from "./paths";

export const DB_FILE = join(WF_ROOT, "team-pi.db");

export type UserRole = "admin" | "member" | "viewer";
export type UserSource = "operators.json" | "invite" | "wecom";

export interface User {
  id: string;
  name: string;          // 登录名（同 OPERATOR_NAME_RE：字母数字-_，1-32 位）
  displayName: string;
  role: UserRole;
  source: UserSource;
  wecomUserId: string | null;
  disabled: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface Session {
  id: string;
  userId: string;
  tokenHash: string;
  deviceName: string;
  clientVersion: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
}

export interface Invite {
  code: string;
  role: UserRole;
  createdBy: string | null; // null = 系统引导（首个 admin）
  usedBy: string | null;
  expiresAt: string;
  createdAt: string;
}

let db: Database | null = null;

/** 懒初始化 + 建表 + 迁移（单例；测试可 inject 临时目录） */
export function getDb(): Database {
  if (db) return db;
  mkdirSync(dirname(DB_FILE), { recursive: true });
  db = new Database(DB_FILE, { create: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'member',
      source TEXT NOT NULL DEFAULT 'invite',
      wecom_user_id TEXT UNIQUE,
      disabled INTEGER NOT NULL DEFAULT 0,
      password_hash TEXT,
      password_salt TEXT,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      device_name TEXT NOT NULL DEFAULT '',
      client_version TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invites (
      code TEXT PRIMARY KEY,
      role TEXT NOT NULL DEFAULT 'member',
      created_by TEXT,
      used_by TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS legacy_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS secrets (
      scope TEXT NOT NULL,
      owner_id TEXT,
      project TEXT,
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      value_enc TEXT NOT NULL,
      updated_by TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (scope, kind, key, owner_id, project)
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
  `);
  migrateOperatorsJson();
  return db;
}

/** 测试/脚本注入：替换单例（传 null 关闭） */
export function setDb(d: Database | null): void { db = d; }

// ---------- 迁移：operators.json → users + legacy_tokens（幂等：已迁条目跳过） ----------
const OPERATORS_FILE = join(WF_ROOT, "operators.json");

function migrateOperatorsJson(): void {
  if (!existsSync(OPERATORS_FILE)) return;
  let entries: { name?: unknown; token?: unknown }[] = [];
  try { entries = JSON.parse(readFileSync(OPERATORS_FILE, "utf8")) ?? []; } catch { return; }
  if (!Array.isArray(entries)) return;
  const now = new Date().toISOString();
  const insUser = db!.prepare(`INSERT OR IGNORE INTO users (id, name, display_name, role, source, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
  const insTok = db!.prepare(`INSERT OR REPLACE INTO legacy_tokens (token_hash, user_id, label) VALUES (?, ?, ?)`);
  const qUser = db!.prepare(`SELECT id FROM users WHERE name = ?`);
  for (const e of entries) {
    const name = String(e?.name ?? "");
    const token = String(e?.token ?? "");
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(name) || !token) continue;
    // 首个迁入者 = admin（迁移时团队只有一个人）；其余 member
    const isFirst = db!.query(`SELECT COUNT(*) AS c FROM users`).get() as { c: number };
    insUser.run(`u_${randomBytes(6).toString("hex")}`, name, name, isFirst.c === 0 ? "admin" : "member", "operators.json", now);
    const uid = (qUser.get(name) as { id: string }).id;
    insTok.run(sha256(token), uid, "migrated");
  }
  // 迁移完成：operators.json 改名归档（auth.ts 读不到即走用户层；保留文件以备回滚）
  try { renameSync(OPERATORS_FILE, `${OPERATORS_FILE}.migrated-${Date.now()}`); } catch { /* 已归档/无权限：下次再试 */ }
}

// ---------- 工具 ----------
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 32).toString("hex");
}

const newId = (p: string) => `${p}_${randomBytes(8).toString("hex")}`;
const newToken = () => randomBytes(32).toString("base64url");

// ---------- 用户 ----------
const rowToUser = (r: any): User => ({
  id: r.id, name: r.name, displayName: r.display_name, role: r.role, source: r.source,
  wecomUserId: r.wecom_user_id, disabled: Boolean(r.disabled), createdAt: r.created_at, lastLoginAt: r.last_login_at,
});

export function listUsers(): User[] {
  return (getDb().query(`SELECT * FROM users ORDER BY created_at`).all() as any[]).map(rowToUser);
}

export function getUserByName(name: string): User | null {
  const r = getDb().query(`SELECT * FROM users WHERE name = ?`).get(String(name)) as any;
  return r ? rowToUser(r) : null;
}

export function getUserById(id: string): User | null {
  const r = getDb().query(`SELECT * FROM users WHERE id = ?`).get(String(id)) as any;
  return r ? rowToUser(r) : null;
}

export const MIN_PASSWORD_LEN = 8;
export function assertPassword(password: string): void {
  if (String(password ?? "").length < MIN_PASSWORD_LEN) throw new Error(`密码至少 ${MIN_PASSWORD_LEN} 位`);
}

export function createUser(input: { name: string; displayName?: string; role?: UserRole; source: UserSource; password?: string; wecomUserId?: string; createdBy?: string | null }): User {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(input.name)) throw new Error("用户名只能含字母数字-_，1-32 位，字母数字开头");
  if (getUserByName(input.name)) throw new Error(`用户名 ${input.name} 已存在`);
  if (input.password !== undefined) assertPassword(input.password);
  const id = newId("u");
  const now = new Date().toISOString();
  const salt = input.password ? randomBytes(16).toString("hex") : null;
  const phash = input.password && salt ? hashPassword(input.password, salt) : null;
  getDb().prepare(`INSERT INTO users (id, name, display_name, role, source, wecom_user_id, password_hash, password_salt, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, input.name, input.displayName ?? input.name, input.role ?? "member", input.source, input.wecomUserId ?? null, phash, salt, now);
  return getUserById(id)!;
}

export function verifyPassword(name: string, password: string): User | null {
  const r = getDb().query(`SELECT * FROM users WHERE name = ?`).get(String(name)) as any;
  if (!r || !r.password_hash || r.disabled) return null;
  const h = hashPassword(String(password), r.password_salt);
  const a = Buffer.from(h, "hex"), b = Buffer.from(r.password_hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b) ? rowToUser(r) : null;
}

export function setPassword(name: string, password: string): void {
  const salt = randomBytes(16).toString("hex");
  getDb().prepare(`UPDATE users SET password_hash = ?, password_salt = ? WHERE name = ?`).run(hashPassword(password, salt), salt, String(name));
}

export function setUserRole(name: string, role: UserRole): void {
  getDb().prepare(`UPDATE users SET role = ? WHERE name = ?`).run(role, String(name));
}

export function setUserDisabled(name: string, disabled: boolean): void {
  getDb().prepare(`UPDATE users SET disabled = ? WHERE name = ?`).run(disabled ? 1 : 0, String(name));
  if (disabled) getDb().prepare(`DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE name = ?)`).run(String(name));
}

export function countAdmins(): number {
  return (getDb().query(`SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND disabled = 0`).get() as { c: number }).c;
}

// ---------- 会话（登录态） ----------
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天

export function createSession(userId: string, meta: { deviceName?: string; clientVersion?: string } = {}): { token: string; session: Session } {
  const token = newToken();
  const now = new Date();
  const s: Session = {
    id: newId("s"), userId, tokenHash: sha256(token),
    deviceName: meta.deviceName ?? "", clientVersion: meta.clientVersion ?? "",
    createdAt: now.toISOString(), lastSeenAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
  };
  getDb().prepare(`INSERT INTO sessions (id, user_id, token_hash, device_name, client_version, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(s.id, s.userId, s.tokenHash, s.deviceName, s.clientVersion, s.createdAt, s.lastSeenAt, s.expiresAt);
  getDb().prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).run(s.createdAt, userId);
  return { token, session: s };
}

export function listSessions(userId: string): Session[] {
  return getDb().query(`SELECT * FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC`).all(userId) as any[];
}

export function revokeSession(userId: string, sessionId: string): void {
  getDb().prepare(`DELETE FROM sessions WHERE id = ? AND user_id = ?`).run(sessionId, userId);
}

export function revokeAllSessions(userId: string): void {
  getDb().prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
}

/** token → 用户（会话 token 优先；未命中再查 legacy_tokens——迁移来的老 token 照常可用） */
export function resolveToken(token: string): { user: User; via: "session" | "legacy" } | null {
  if (!token) return null;
  const th = sha256(token);
  const now = new Date().toISOString();
  const s = getDb().query(`SELECT * FROM sessions WHERE token_hash = ?`).get(th) as any;
  if (s) {
    if (s.expires_at < now) { getDb().prepare(`DELETE FROM sessions WHERE id = ?`).run(s.id); return null; }
    const u = getDb().query(`SELECT * FROM users WHERE id = ?`).get(s.user_id) as any;
    if (!u || u.disabled) return null;
    getDb().prepare(`UPDATE sessions SET last_seen_at = ? WHERE id = ?`).run(now, s.id);
    return { user: rowToUser(u), via: "session" };
  }
  const lt = getDb().query(`SELECT * FROM legacy_tokens WHERE token_hash = ?`).get(th) as any;
  if (lt) {
    const u = getDb().query(`SELECT * FROM users WHERE id = ?`).get(lt.user_id) as any;
    if (!u || u.disabled) return null;
    return { user: rowToUser(u), via: "legacy" };
  }
  return null;
}

// ---------- 邀请码 ----------
export function createInvite(input: { role?: UserRole; createdBy?: string | null; ttlHours?: number } = {}): Invite {
  const code = randomBytes(5).toString("hex").toUpperCase(); // 10 位大写 hex
  const now = new Date();
  const inv: Invite = {
    code, role: input.role ?? "member", createdBy: input.createdBy ?? null, usedBy: null,
    expiresAt: new Date(now.getTime() + (input.ttlHours ?? 24 * 7) * 3600_000).toISOString(),
    createdAt: now.toISOString(),
  };
  getDb().prepare(`INSERT INTO invites (code, role, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(inv.code, inv.role, inv.createdBy, inv.expiresAt, inv.createdAt);
  return inv;
}

export function listInvites(): Invite[] {
  return getDb().query(`SELECT * FROM invites ORDER BY created_at DESC`).all() as any[];
}

/** 邀请码注册：校验有效 → 建用户（设密码）→ 标记已用 → 发首个会话 */
export function redeemInvite(code: string, input: { name: string; password: string; displayName?: string }, meta: { deviceName?: string; clientVersion?: string } = {}): { user: User; token: string } {
  const inv = getDb().query(`SELECT * FROM invites WHERE code = ?`).get(String(code).trim().toUpperCase()) as any;
  if (!inv) throw new Error("邀请码无效");
  if (inv.used_by) throw new Error("邀请码已被使用");
  if (inv.expires_at < new Date().toISOString()) throw new Error("邀请码已过期");
  assertPassword(input.password);
  const user = createUser({ name: input.name, displayName: input.displayName, role: inv.role, source: "invite", password: input.password });
  getDb().prepare(`UPDATE invites SET used_by = ? WHERE code = ?`).run(user.id, inv.code);
  const { token } = createSession(user.id, meta);
  return { user, token };
}

/** 系统引导：没有任何用户时，首个注册者成为 admin（等价旧 operators.json「首 token bootstrap」语义） */
export function hasAnyUser(): boolean {
  return (getDb().query(`SELECT COUNT(*) AS c FROM users`).get() as { c: number }).c > 0;
}

export function bootstrapFirstAdmin(input: { name: string; password: string; displayName?: string }, meta: { deviceName?: string; clientVersion?: string } = {}): { user: User; token: string } {
  if (hasAnyUser()) throw new Error("系统已有用户，请用邀请码注册或联系管理员");
  assertPassword(input.password);
  const user = createUser({ name: input.name, displayName: input.displayName, role: "admin", source: "invite", password: input.password });
  const { token } = createSession(user.id, meta);
  return { user, token };
}
