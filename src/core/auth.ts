// auth.ts — TEAM-DEPLOY A1/A3：一人一 token 鉴权 + operator 请求上下文 + per-user auth 文件解析。
// 服务端持有 {name, token} 条目表（WF_ROOT/operators.json 手工维护，权限 600），身份由服务端从
// Authorization: Bearer <token> 解出（timing-safe 比对），不信任客户端自报。
// TEAM_PI_AUTH=off 全放行（本地单人调试）；operators.json 缺失/为空 = 无鉴权对象，退回单人模式
// （启动横幅明示，建好 operators.json 即自动开启——「默认 on」的落地形态）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { WF_ROOT, AGENT_DIR, AUTH_FILE } from "./paths";
import { hasAnyUser, resolveToken, verifyPassword } from "./user-store";
import { sharedOperatorStore } from "./call-context"; // A2 遗留：store 挂 globalThis，云效写扩展（jiti 独立实例）经桥共享，见 call-context.ts

export const OPERATORS_FILE = join(WF_ROOT, "operators.json");

/** operators.json 一条：[{name, token}]。name 同时是 per-user auth 文件名与审计/分支后缀的操作者标识 */
export interface OperatorEntry { name: string; token: string }

/** operator 名合法形态：字母数字开头，1-32 位字母数字-_（同时保证分支名/文件名/日志安全） */
export const OPERATOR_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

export function loadOperators(): OperatorEntry[] {
  try {
    const raw = JSON.parse(readFileSync(OPERATORS_FILE, "utf8"));
    if (!Array.isArray(raw)) return [];
    const out: OperatorEntry[] = [];
    for (const x of raw) {
      if (!x || typeof x.name !== "string" || typeof x.token !== "string" || !x.name || !x.token) continue;
      if (!OPERATOR_NAME_RE.test(x.name)) { console.error(`[auth] operators.json 条目 name=${JSON.stringify(x.name)} 含非法字符（仅限字母数字-_，1-32 位），已跳过`); continue; }
      out.push({ name: x.name, token: x.token });
    }
    return out;
  } catch { return []; } // 文件缺失/写坏 = 空（单人模式），fail-open for bootstrap
}

/** timing-safe token 摘要比对（防逐字节计时侧信道） */
const tokenDigest = (t: string) => createHash("sha256").update(t).digest();

function tokenMatches(a: string, b: string): boolean {
  return timingSafeEqual(tokenDigest(a), tokenDigest(b));
}

/**
 * 鉴权开关三态：
 * - off：TEAM_PI_AUTH=off → 全放行（单人调试）
 * - bootstrap：开关 on 但 operators.json 缺失/无有效条目 → 放行 + 明示（不把既有部署锁死在外面）
 * - on：有 operator 表 → 强制鉴权
 */
export function authMode(): "off" | "bootstrap" | "on" {
  if (process.env.TEAM_PI_AUTH === "off") return "off";
  // D-1：用户层（SQLite）有用户 = on；operators.json 迁移后已归档，不能再作为唯一判定
  if (loadOperators().length) return "on";
  if (hasAnyUser()) return "on";
  return "bootstrap";
}

export interface OperatorContext { operator: string | null }

/** 从请求解出操作者：Authorization: Bearer <token>；SSE（EventSource 无法带 header）允许 ?token= 查询参数。
 *  D-1：优先走用户层（会话 token / 迁移的 legacy token，user-store SQLite）；未命中再退回 operators.json 原路（测试/回滚兜底） */
export function resolveOperator(req: Request): string | null {
  let token = "";
  const h = req.headers.get("authorization");
  const m = h ? /^Bearer\s+(.+)$/i.exec(h.trim()) : null;
  if (m?.[1]) token = m[1];
  if (!token) { try { token = new URL(req.url).searchParams.get("token") ?? ""; } catch { /* 非 http URL */ } }
  if (!token) return null;
  const u = resolveToken(token);
  if (u) return u.user.name;
  const hit = loadOperators().find((o) => tokenMatches(o.token, token));
  return hit?.name ?? null;
}

/** 登录校验（POST /auth/login）：D-1 走用户名+密码；兼容老 name+token 双因子（operators.json 迁移期） */
export function verifyLogin(name: string, token: string): boolean {
  if (verifyPassword(String(name), String(token))) return true;
  const hit = loadOperators().find((o) => o.name === String(name));
  return Boolean(hit && token && tokenMatches(hit.token, String(token)));
}

// ---------- operator 请求上下文（AsyncLocalStorage，沿 await 链传播；对齐 bus.ts ridStore 模式） ----------
// store 用 call-context.ts 的共享实例（globalThis 桥）：云效写扩展在 jiti 独立实例里经桥读同一 store
// 取 operator 用于审计——换成模块私有实例会静默断掉扩展侧身份链（call-context.test.ts 守护此约定）。
const operatorStore = sharedOperatorStore;

/** 在指定操作者上下文中执行 fn：期间 currentOperator() 返回它（advance/audit/分支命名/runRole 全链路可取） */
export function runWithOperator<T>(operator: string | null | undefined, fn: () => T): T {
  return operatorStore.run(operator || LEGACY_OPERATOR, fn);
}

/** 当前操作者；无请求上下文（定时任务/频道消息）= legacy（单人模式语义，沿用全局 auth.json） */
export function currentOperator(): string {
  return operatorStore.getStore() ?? LEGACY_OPERATOR;
}

export const LEGACY_OPERATOR = "legacy";
export const isLegacyOperator = (op: string | null | undefined): boolean => !op || op === LEGACY_OPERATOR;

// ---------- A3：per-user auth 文件解析 ----------
// 模型目录（models.json/models-store.json）团队共享一份；凭据按用户隔离：AGENT_DIR/auth-{operator}.json。
// legacy 沿用现有全局 auth.json（单人模式零迁移）。
export function authPathFor(operator: string | null | undefined): string {
  if (isLegacyOperator(operator)) return AUTH_FILE;
  const name = String(operator);
  if (!OPERATOR_NAME_RE.test(name)) throw new Error(`非法 operator 名 ${JSON.stringify(name)}（仅限字母数字-_，1-32 位）`);
  return join(AGENT_DIR, `auth-${name}.json`);
}

// ---------- A1：HTTP 鉴权闸（kernel fetch 前置；纯函数可单测） ----------
export type GateResult = { pass: true; operator: string } | { pass: false; response: Response };

/** 免鉴权面：静态 UI（登录页在其中）、登录接口本身、runner 自证路径（携带的是 runner token 而非 operator token——
 *  route 内按 runner-hub 自校验 id+token；豁免仅此三条，register/runners 仍走 operator 闸）。其余一律要 token（鉴权 on 时）。 */
export function isExemptPath(pathname: string, method: string): boolean {
  if (pathname === "/" || pathname.startsWith("/ui")) return true;
  if (pathname === "/auth/login" && method === "POST") return true;
  if (pathname === "/auth/register" && method === "POST") return true; // 邀请码注册（凭邀请码本身准入；bootstrap 态另有首管理员引导）
  if (pathname === "/auth/bootstrap" && method === "POST") return true; // 首管理员引导（有用户后 route 内 404 关闭）
  if (pathname === "/auth/state" && method === "GET") return true; // 登录页探测（是否有用户/当前操作者），无敏感面
  if (pathname === "/runner/heartbeat" && method === "POST") return true; // 模式 C H1：runner 自证身份，不过 operator 闸
  // 模式 C H2：poll 分发/result 回填同口径——runner token 自证（route 内校验 id+token+租约归属）
  if (pathname === "/runner/poll" && method === "POST") return true;
  if (pathname === "/runner/register" && method === "POST") return true; // 模式 C H1：runner 首次注册（公开语义，配 rate limit；route 内校验 name 合法性）
  if (pathname === "/runner/result" && method === "POST") return true;
  if (pathname.startsWith("/runner/download/") && method === "GET") return true; // 公开分发：代理源码（无凭据，代码本身公开）
  if (pathname === "/runner/setup.sh" && method === "GET") return true; // 公开分发：一键安装+常驻脚本（token 由使用者作为参数传入，脚本本身无凭据）
  if (pathname === "/client/manifest" && method === "GET") return true; // 公开分发：桌面客户端版本清单（无凭据）
  if (pathname.startsWith("/client/download/") && method === "GET") return true; // 公开分发：桌面客户端安装包（无凭据；文件名白名单校验在 route 内）
  return false;
}

export function authGate(method: string, pathname: string, req: Request): GateResult {
  const mode = authMode();
  if (mode !== "on") return { pass: true, operator: LEGACY_OPERATOR };
  if (isExemptPath(pathname, method)) return { pass: true, operator: LEGACY_OPERATOR };
  const op = resolveOperator(req);
  if (!op) {
    return { pass: false, response: Response.json(
      { error: "未认证：请先 POST /auth/login {name, token}，之后所有请求带 Authorization: Bearer <token>（SSE 可用 ?token=）" },
      { status: 401 }) };
  }
  return { pass: true, operator: op };
}
