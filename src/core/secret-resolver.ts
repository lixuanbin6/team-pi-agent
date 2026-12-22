// secret-resolver.ts — D-2 凭据解析层：secrets 优先 → env 兜底（兼容期双轨，迁移完成后 env 仅作回滚路径）。
//   所有三方凭据/团队配置的读取统一走这里；调用方不再直接 process.env.XXX。
//   extensions（jiti 独立实例）经 globalThis 桥（call-context 模式）读同一实现。
import { getAllSecrets, getSecret } from "./secret-store";
import { hasAnyUser } from "./user-store";

/** 单键读取：team scope secrets 优先 → env 兜底 */
export function resolveSecret(kind: import("./secret-store").SecretKind, key: string, envVar: string): string | null {
  const v = getSecret("team", kind, key);
  if (v !== null && v !== "") return v;
  const e = process.env[envVar]?.trim();
  return e || null;
}

/** kind 全量键值（团队配置用：orgId/spaceId/statusJson 等） */
export function resolveSecretAll(kind: import("./secret-store").SecretKind): Record<string, string> {
  return getAllSecrets("team", kind);
}

// ---------- 云效团队配置（原 yunxiao-team.ts 的硬编码默认值 → DB team scope，缺省回落现值保证零中断） ----------
export interface YunxiaoTeamCfg {
  orgId: string;
  spaceId: string;
  statusIds: Record<string, string>;
  ticketPrefix: string;       // 工单编号前缀（如 HLKCRM），正则由它生成
  defaultAssignee: string;
  taskCustomFields?: Record<string, string>; // 建任务必填自定义字段（任务类型/优先级）
}

/** 云效团队配置：DB team scope kind=yunxiao → 现值兜底（零中断：未配置时行为与旧版完全一致） */
export function resolveYunxiaoTeamCfg(): YunxiaoTeamCfg {
  const s = resolveSecretAll("yunxiao");
  return {
    orgId: s.orgId || "68b533edefefeec54ed622b6",
    spaceId: s.spaceId || "f9464a01e909d4da2a63b54e5d",
    statusIds: s.statusJson ? (safeJson(s.statusJson) as Record<string, string>) : {
      "未开始": "f98acc0cbd850d327325903227", "处理中": "100010", "进行中": "100010", "已完成": "100014", "已阻塞": "100012",
    },
    ticketPrefix: s.ticketPrefix || "HLKCRM",
    defaultAssignee: s.defaultAssignee || "68ec74a419f260d93e7bbe2f",
    taskCustomFields: s.taskCustomFieldsJson ? (safeJson(s.taskCustomFieldsJson) as Record<string, string>) : undefined,
  };
}

/** 云效 token：secrets(kind=yunxiao,key=token) → env 兜底 */
export function resolveYunxiaoToken(): string | null {
  return resolveSecret("yunxiao", "token", "YUNXIAO_ACCESS_TOKEN")
    ?? process.env.YUNXIAO_TOKEN?.trim() ?? null;
}

/** 工单编号形态（由团队前缀生成，原硬编码 /^HLKCRM-\d+$/） */
export function yunxiaoTicketIdPattern(prefix: string = resolveYunxiaoTeamCfg().ticketPrefix): RegExp {
  return new RegExp(`^${prefix}-\\d+$`);
}

// ---------- GitLab ----------
export function resolveGitlabCfg(): { base: string; token: string; host: string } | null {
  const base = resolveSecret("gitlab", "baseUrl", "GITLAB_BASE_URL")?.replace(/\/+$/, "");
  const token = resolveSecret("gitlab", "token", "GITLAB_TOKEN");
  if (!base || !token) return null;
  let host = resolveSecret("gitlab", "host", "GITLAB_HOST") ?? "";
  if (!host) { try { host = new URL(base).hostname; } catch { host = ""; } }
  return { base, token, host };
}

// ---------- Jenkins ----------
export function resolveJenkinsCreds(): { url: string | null; user: string | null; token: string | null } {
  return {
    url: resolveSecret("jenkins", "url", "JENKINS_URL"),
    user: resolveSecret("jenkins", "user", "JENKINS_USER"),
    token: resolveSecret("jenkins", "token", "JENKINS_TOKEN"),
  };
}

// ---------- 腾讯文档 ----------
export function resolveTencentDocsToken(): string | null {
  return resolveSecret("tencent_docs", "token", "TENCENT_DOCS_TOKEN");
}

// ---------- 企微 ----------
export function resolveWecomWebhook(): string | null {
  return resolveSecret("wecom", "webhook", "WECOM_WEBHOOK");
}

// ---------- 团队 GLM key（无人值守+兜底；成员个人 key 在客户端本地，中心不存） ----------
export function resolveTeamModelKey(): string | null {
  return resolveSecret("glm_team", "apiKey", "TEAM_PI_MODEL_KEY");
}

function safeJson(s: string): unknown {
  try { return JSON.parse(s); } catch { return {}; }
}

// ---------- jiti extensions 桥（云效写扩展/腾讯文档扩展在独立实例读凭据） ----------
// 模式同 call-context：挂 globalThis，独立 jiti 实例经桥读同一实现。
type SecretBridge = {
  getYunxiaoToken: () => string | null;
  getYunxiaoTeamCfg: () => YunxiaoTeamCfg;
  getTencentDocsToken: () => string | null;
  getWecomWebhook: () => string | null;
};
const BRIDGE_KEY = "__team_pi_secret_bridge__";

export function installSecretBridge(): void {
  (globalThis as unknown as Record<symbol, unknown>)[BRIDGE_KEY as unknown as symbol] = {
    getYunxiaoToken: resolveYunxiaoToken,
    getYunxiaoTeamCfg: resolveYunxiaoTeamCfg,
    getTencentDocsToken: resolveTencentDocsToken,
    getWecomWebhook: resolveWecomWebhook,
  } satisfies SecretBridge;
}

export function readSecretBridge(): SecretBridge | null {
  return ((globalThis as unknown as Record<symbol, unknown>)[BRIDGE_KEY as unknown as symbol] as SecretBridge) ?? null;
}

// hasAnyUser 引用说明：保留 import 供 bootstrap 路由语义检查用（避免未用告警由调用方决定）
void hasAnyUser;
