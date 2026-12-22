// secret-store.test.ts — D-2 凭据保险箱：加密回环/脱敏/CRUD/scope 隔离/错误主密钥
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import {
  decryptValue, deleteSecret, encryptValue, getAllSecrets, getSecret, listSecrets,
  maskValue, setSecretDb, setSecret,
} from "./secret-store";

let tmp: string;
beforeEach(() => {
  tmp = join(process.env.TEST_TMP_DIR ?? "/tmp", `secret-store-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmp, { recursive: true });
});
afterEach(() => { setSecretDb(null); try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const freshDb = () => {
  const d = new Database(":memory:");
  d.exec(`CREATE TABLE secrets (scope TEXT NOT NULL, owner_id TEXT, project TEXT, kind TEXT NOT NULL, key TEXT NOT NULL,
    value_enc TEXT NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL,
    PRIMARY KEY (scope, kind, key, owner_id, project));`);
  setSecretDb(d);
  return d;
};

describe("D-2 凭据保险箱", () => {
  test("加密回环：encrypt→decrypt 原样；同明文两次加密密文不同（随机 iv）", () => {
    const enc1 = encryptValue("my-super-token-abc");
    const enc2 = encryptValue("my-super-token-abc");
    expect(decryptValue(enc1)).toBe("my-super-token-abc");
    expect(enc1).not.toBe(enc2);
  });

  test("篡改密文 → decrypt 抛错（GCM authTag 校验）", () => {
    const enc = encryptValue("secret");
    const [iv, tag, data] = enc.split(":");
    const tampered = `${iv}:${tag}:${Buffer.from("tampered").toString("base64")}`;
    expect(() => decryptValue(tampered)).toThrow();
  });

  test("脱敏：<8 位全遮；≥8 位保前2后2", () => {
    expect(maskValue("abc")).toBe("****");
    expect(maskValue("12345678")).toBe("12****78");
  });

  test("CRUD：set→get→list 脱敏→delete", () => {
    freshDb();
    setSecret({ scope: "team", kind: "yunxiao", key: "token", value: "yunxiao-access-token-value", updatedBy: "lixb" });
    expect(getSecret("team", "yunxiao", "token")).toBe("yunxiao-access-token-value");
    const metas = listSecrets("team");
    expect(metas.length).toBe(1);
    expect(metas[0].masked).toBe("yu****ue"); // 值脱敏
    expect(metas[0].masked).not.toContain("access-token");
    expect(deleteSecret("team", "yunxiao", "token").ok).toBe(true);
    expect(getSecret("team", "yunxiao", "token")).toBeNull();
  });

  test("scope 隔离：team 与 user 同 kind+key 互不覆盖；user 必须带 ownerId", () => {
    freshDb();
    setSecret({ scope: "team", kind: "model", key: "glm", value: "team-key", updatedBy: "lixb" });
    setSecret({ scope: "user", kind: "model", key: "glm", value: "personal-key", ownerId: "u_lixb" });
    expect(getSecret("team", "model", "glm")).toBe("team-key");
    expect(getSecret("user", "model", "glm", { ownerId: "u_lixb" })).toBe("personal-key");
    expect(() => setSecret({ scope: "user", kind: "model", key: "glm", value: "x" })).toThrow("ownerId");
  });

  test("getAllSecrets：一次拿 kind 全键值（解析层便捷读取）", () => {
    freshDb();
    setSecret({ scope: "team", kind: "yunxiao", key: "orgId", value: "org-123", updatedBy: "lixb" });
    setSecret({ scope: "team", kind: "yunxiao", key: "spaceId", value: "space-456", updatedBy: "lixb" });
    setSecret({ scope: "team", kind: "yunxiao", key: "token", value: "tk", updatedBy: "lixb" });
    const all = getAllSecrets("team", "yunxiao");
    expect(all.orgId).toBe("org-123");
    expect(Object.keys(all).length).toBe(3);
  });
});
