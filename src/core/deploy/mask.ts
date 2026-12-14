// mask.ts — deploy 域内置的通用脱敏（发布配置 UI 化 v2，PLAN-DEPLOY-CONFIG-UI §2/§6 风险 #1）
//
// 纪律（前次底稿教训）：**禁止 import wecom-secret**（接缝违规——企微域的脱敏不跨域复用），
// 本文件只提供与平台无关的通用形态：user 尾 4 位回显 + hasToken 布尔。真实值只活在凭据文件/环境变量里，
// 任何 HTTP 响应体、审计日志、console 输出都不允许出现 token/user 明文（测试有零 token 断言兜底）。

/** 用户名脱敏回显：只留尾 4 位（***eone）；空/非串 → 空串（「未配置」与「已脱敏」在 UI 上可区分） */
export function maskUserTail(user?: unknown): string {
  const u = typeof user === "string" ? user.trim() : "";
  return u ? `***${u.slice(-4)}` : "";
}

/**
 * options 的展示净化（GET/PUT 响应回显用）：
 * schema 纪律是 options 只放「凭据引用」（url/credFile/envParam/…Env），值永不该出现在配置里；
 * 这里做纵深防御——万一有人手编 deploy.json 把 token/secret 写进了 options，回显前按键名黑名单打码：
 *   - 键名命中 /token|secret|password/i → 值替换为 "***"（键保留：UI 能看到「这里有个不该有的字段」）
 *   - 键名恰为 user → maskUserTail（引用语义下不该有值，防御性脱敏）
 * 其余键原样透传（url/credFile/envParam 等引用本就不是秘密）。
 */
export function sanitizeOptionsForClient(options?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(options ?? {})) {
    if (/token|secret|password/i.test(k)) { out[k] = "***"; continue; }
    if (k === "user") { out[k] = maskUserTail(v); continue; }
    out[k] = v;
  }
  return out;
}
