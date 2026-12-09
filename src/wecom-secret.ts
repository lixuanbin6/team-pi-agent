// wecom-secret.ts — H8：频道 secret 的脱敏回显 / 保存合并 / env 化解析（纯函数 + process.env，可单测）。
// 原则：真实 secret 只允许存在于两处——盘上的 ~/.pi/workspaces/.env、内核内存。
// workspace.json 与 REST 响应一律不出现明文：落盘走 secretEnv 引用（迁移见 scripts/migrate-wecom-secrets.ts），
// 未迁移的存量明文在 GET 时脱敏、在 save 时按合并语义保留原值。

export interface ChannelSecretFields { secret?: string; secretEnv?: string }

/** 频道名 → env 变量名（WE_COM_<NAME>_SECRET；非 ASCII 字符折叠为 _，迁移脚本据此落 .env） */
export const envVarNameFor = (name: string): string =>
  `WE_COM_${String(name).trim().replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}_SECRET`;

/** 脱敏回显：只留尾 4 位（对齐 WaPi maskSecret），空值归空串 */
export const maskSecret = (s?: string): string => (s ? `***${s.slice(-4)}` : "");

/** masked 形式判定（前端回传的 ***xxx 视为「未改动的回显」，不覆盖真实值） */
export const isMaskedSecret = (s?: string): boolean => typeof s === "string" && s.startsWith("***");

/**
 * GET /wecom-channels 响应脱敏（CU-1 H8-a）：
 *  - 明文配置 → secret 只回尾 4 位（***abcd），masked:true 恒置；
 *  - secretEnv 配置 → secret 置空 + secretReady（env 是否已配置，语义对齐 /mcp 的 envReady）。
 */
export function maskChannelForClient(c: ChannelSecretFields & Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...c, masked: true };
  if (out.secretEnv) {
    out.secret = "";
    out.secretReady = Boolean(process.env[String(out.secretEnv)]);
  } else {
    out.secret = maskSecret(typeof out.secret === "string" ? out.secret : "");
    delete out.secretReady;
  }
  return out;
}

/** connect 时解析真实 secret：secretEnv 优先读 env；无 env 回明文（存量未迁移配置的兼容路径） */
export function resolveChannelSecret(c: ChannelSecretFields): string {
  if (c.secretEnv) return String(process.env[c.secretEnv] ?? "");
  return String(c.secret ?? "");
}

export type SecretMergeResult = { ok: true; fields: ChannelSecretFields } | { ok: false; reason: string };

/**
 * save 合并语义（CU-1 H8-b）：名字/角色/开关随便改，secret 字段是 masked 形式（***xxx）或空时保留盘上原值。
 *  - 显式传新明文 → 覆盖并清除 secretEnv（用户在密码框输入了新值 = 要用新值）；
 *  - 显式传 secretEnv → env 通道，secret 不落盘（值在 connect 时经 resolveChannelSecret 读 env）；
 *  - masked/空 secret + 无新 env → 继承盘上原值（secretEnv 优先，其次存量明文）；
 *  - 全新频道且两者皆无 → ok:false（路由层回 400）。
 */
export function mergeChannelSecret(incoming: ChannelSecretFields, existing?: ChannelSecretFields): SecretMergeResult {
  const plain = String(incoming.secret ?? "");
  if (plain && !isMaskedSecret(plain)) return { ok: true, fields: { secret: plain } };
  const env = String(incoming.secretEnv ?? "").trim();
  if (env) return { ok: true, fields: { secretEnv: env } };
  if (existing?.secretEnv) return { ok: true, fields: { secretEnv: existing.secretEnv } };
  if (existing?.secret) return { ok: true, fields: { secret: existing.secret } };
  return { ok: false, reason: "缺 secret：提供明文 secret 或 secretEnv（env 变量名）；存量频道请保持回显的 masked 值原样保存" };
}
