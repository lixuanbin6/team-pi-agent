// secret-store.ts — D-2 凭据保险箱：三方 token/团队配置加密存中心 SQLite，UI 配置，代码零硬编码。
//   scope: team（admin 管理，全队共享：云效/GitLab/Jenkins/腾讯文档/企微/团队 GLM key）
//        | user（成员个人：我的 GLM key、我的 ES/dbx 凭据）
//        | project（项目级覆盖）
//   加密：AES-256-GCM；主密钥 env TEAM_PI_MASTER_KEY 优先，否则 WF_ROOT/.master-key（600，首启自动生成）。
//   存储格式：iv(12B):authTag(16B):ciphertext 全 base64 三段拼接。
//   兼容期双轨：读取方约定「secrets 优先 → env 兜底」（解析层各自实现，本模块只管存取）。
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { WF_ROOT } from "./paths";

export type SecretScope = "team" | "user" | "project";
export const SECRET_KINDS = [
  "yunxiao", "gitlab", "jenkins", "tencent_docs", "wecom", "glm_team", "elastic", "dbx", "nacos", "model",
] as const;
export type SecretKind = (typeof SECRET_KINDS)[number];

const MASTER_KEY_FILE = join(WF_ROOT, ".master-key");

let masterKeyCache: Buffer | null = null;

/** 主密钥：env 优先 → 文件（首启生成 32B 随机，600） */
function masterKey(): Buffer {
  if (masterKeyCache) return masterKeyCache;
  const fromEnv = process.env.TEAM_PI_MASTER_KEY?.trim();
  if (fromEnv) {
    masterKeyCache = fromEnv.length >= 64
      ? Buffer.from(fromEnv, "hex")
      : createHash("sha256").update(fromEnv).digest(); // 短 passphrase 派生
    return masterKeyCache;
  }
  if (existsSync(MASTER_KEY_FILE)) {
    masterKeyCache = Buffer.from(readFileSync(MASTER_KEY_FILE, "utf8").trim(), "hex");
  } else {
    masterKeyCache = randomBytes(32);
    mkdirSync(WF_ROOT, { recursive: true });
    writeFileSync(MASTER_KEY_FILE, masterKeyCache!.toString("hex") + "\n", { mode: 0o600 });
  }
  return masterKeyCache;
}

/** 测试/多实例注入（同 user-store.setDb 模式） */
let dbOverride: Database | null = null;
export function setSecretDb(d: Database | null): void { dbOverride = d; }

function getDb(): Database {
  if (dbOverride) return dbOverride;
  // 复用 user-store 的单例（同文件同连接；避免双连接 WAL 竞争）
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { getDb: getUserDb } = require("./user-store") as { getDb: () => Database };
  return getUserDb();
}

// ---------- 加解密 ----------
export function encryptValue(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${enc.toString("base64")}`;
}

export function decryptValue(stored: string): string {
  const [ivB64, tagB64, dataB64] = stored.split(":");
  if (!ivB64 || !tagB64 || !dataB64) throw new Error("secret 存储格式损坏");
  const decipher = createDecipheriv("aes-256-gcm", masterKey(), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}

/** 脱敏回显：保留前 2 后 2（≥8 位才脱敏，短值全遮） */
export function maskValue(plain: string): string {
  if (plain.length < 8) return "****";
  return `${plain.slice(0, 2)}****${plain.slice(-2)}`;
}

// ---------- CRUD ----------
export function setSecret(input: {
  scope: SecretScope; kind: SecretKind; key: string; value: string;
  ownerId?: string | null; project?: string | null; updatedBy?: string | null;
}): { ok: true } {
  const scope = input.scope;
  const ownerId = input.scope === "user" ? input.ownerId ?? null : null;
  const project = input.scope === "project" ? input.project ?? null : null;
  if (input.scope === "user" && !ownerId) throw new Error("user scope 必须带 ownerId");
  if (input.scope === "project" && !project) throw new Error("project scope 必须带 project");
  const enc = encryptValue(input.value);
  const now = new Date().toISOString();
  getDb().prepare(`
    INSERT INTO secrets (scope, owner_id, project, kind, key, value_enc, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope, kind, key, owner_id, project)
    DO UPDATE SET value_enc = excluded.value_enc, updated_by = excluded.updated_by, updated_at = excluded.updated_at
  `).run(scope, ownerId, project, input.kind, input.key, enc, input.updatedBy ?? null, now);
  return { ok: true };
}

export function getSecret(scope: SecretScope, kind: SecretKind, key: string, opts: { ownerId?: string | null; project?: string | null } = {}): string | null {
  const ownerId = scope === "user" ? opts.ownerId ?? null : null;
  const project = scope === "project" ? opts.project ?? null : null;
  const row = getDb().prepare(
    `SELECT value_enc FROM secrets WHERE scope = ? AND kind = ? AND key = ? AND owner_id IS ? AND project IS ?`
  ).get(scope, kind, key, ownerId, project) as { value_enc: string } | null;
  if (!row) return null;
  try { return decryptValue(row.value_enc); } catch { return null; } // 主密钥轮换/损坏 → 视同未配置（调用方走 env 兜底）
}

export function deleteSecret(scope: SecretScope, kind: SecretKind, key: string, opts: { ownerId?: string | null; project?: string | null } = {}): { ok: boolean } {
  const ownerId = scope === "user" ? opts.ownerId ?? null : null;
  const project = scope === "project" ? opts.project ?? null : null;
  const r = getDb().prepare(
    `DELETE FROM secrets WHERE scope = ? AND kind = ? AND key = ? AND owner_id IS ? AND project IS ?`
  ).run(scope, kind, key, ownerId, project);
  return { ok: r.changes > 0 };
}

export interface SecretMeta { scope: SecretScope; kind: SecretKind; key: string; masked: string; updatedBy: string | null; updatedAt: string }

/** 列表（值脱敏）：team scope 全量（admin 用）；user scope 传 ownerId 只看自己的 */
export function listSecrets(scope: SecretScope, opts: { ownerId?: string | null; kind?: SecretKind } = {}): SecretMeta[] {
  const ownerId = scope === "user" ? opts.ownerId ?? null : null;
  const rows = opts.kind
    ? getDb().query(`SELECT scope, owner_id, project, kind, key, value_enc, updated_by, updated_at FROM secrets WHERE scope = ? AND owner_id IS ? AND kind = ?`).all(scope, ownerId, opts.kind) as any[]
    : getDb().query(`SELECT scope, owner_id, project, kind, key, value_enc, updated_by, updated_at FROM secrets WHERE scope = ? AND owner_id IS ?`).all(scope, ownerId) as any[];
  return rows.flatMap((r) => {
    let plain: string;
    try { plain = decryptValue(r.value_enc); } catch { return []; } // 解不开的跳过（不暴露密文）
    return [{ scope, kind: r.kind, key: r.key, masked: maskValue(plain), updatedBy: r.updated_by, updatedAt: r.updated_at }];
  });
}

/** 批量便捷读取：kind 下全部键值对（解析层用：resolveYunxiaoConfig 一次拿全） */
export function getAllSecrets(scope: SecretScope, kind: SecretKind, opts: { ownerId?: string | null } = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const meta of listSecrets(scope, { ...opts, kind })) {
    const v = getSecret(scope, kind, meta.key, { ownerId: opts.ownerId });
    if (v !== null) out[meta.key] = v;
  }
  return out;
}
