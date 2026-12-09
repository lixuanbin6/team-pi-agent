// 测试环境 API 实测扩展：登录拿 token → 带 token 调接口。
// 配置全经环境注入（kernel 读项目 workspace.json 的 apiTest 节拼成 API_TEST_CONFIG），
// 未配置时静默跳过——其他项目零影响。host 白名单钉死 baseUrl，调不了别的环境。
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const CALL_TIMEOUT_MS = 30_000;

interface ApiTestCfg {
	baseUrl: string;        // 例如 https://develop.meiguanjia.net
	loginPath: string;      // 例如 /api/auth/login
	userKey?: string;       // 登录体用户字段名，默认 username
	passKey?: string;       // 登录体密码字段名，默认 password
	extraBody?: string;     // 额外登录参数（JSON 字符串，如 sn/clientId/deviceType）
	tokenField?: string;    // 响应里 token 的点路径，默认 data.token
	tokenHeader?: string;   // 业务请求头名，默认 Authorization
	tokenPrefix?: string;   // 头前缀，默认 "Bearer "
	probePath?: string;     // 探活只读接口（/apitest/test 用；扩展内不用）
	userEnv?: string;       // 凭据 env key
	passEnv?: string;
}

// ponytail: 点路径只支持 a.b.c，够 tokenField 用
function dig(obj: unknown, path: string): unknown {
	return path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);
}

let cfg: ApiTestCfg | null = null;
try { cfg = process.env.API_TEST_CONFIG ? JSON.parse(process.env.API_TEST_CONFIG) as ApiTestCfg : null; } catch { cfg = null; }

let token: string | null = null;
let uid = ""; let mid = ""; // 登录响应里的 userId/merchantId，业务请求要当请求头带
let tokenClientId = "default"; // 当前缓存 token 的端别（default=extraBody 固定值）

async function login(): Promise<string> {
	if (!cfg) throw new Error("未配置 apiTest（项目 workspace.json）");
	const user = cfg.userEnv ? process.env[cfg.userEnv] : undefined;
	const pass = cfg.passEnv ? process.env[cfg.passEnv] : undefined;
	if (!user || !pass) throw new Error(`缺凭据：.env 里需要 ${cfg.userEnv}/${cfg.passEnv}`);
	// ponytail: API_LOGIN_CLIENT_ID 可按 Case 端别覆盖 clientId（C端=mp），token 缓存按 clientId 区分
	const override = process.env.API_LOGIN_CLIENT_ID?.trim();
	const extra: Record<string, unknown> = cfg.extraBody ? JSON.parse(cfg.extraBody) : {};
	if (override) extra.clientId = override;
	if (override) process.env.API_LOGIN_CLIENT_ID = ""; // 一次性：只影响下一次登录
	const r = await fetch(cfg.baseUrl + cfg.loginPath, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ [cfg.userKey ?? "username"]: user, [cfg.passKey ?? "password"]: pass, ...extra }),
		signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
	});
	if (!r.ok) throw new Error(`登录失败 HTTP ${r.status}`);
	const body = await r.json().catch(() => ({}));
	const t = dig(body, cfg.tokenField ?? "data.token");
	if (!t || typeof t !== "string") throw new Error(`登录响应里 ${cfg.tokenField ?? "data.token"} 没取到 token`);
	token = t;
	uid = String(dig(body, "content.userId") ?? dig(body, "data.userId") ?? "");
	mid = String(dig(body, "content.merchantId") ?? dig(body, "data.merchantId") ?? "");
	return t;
}

async function ensureToken(): Promise<string> {
	return token ?? await login();
}

const METHOD_OK = /^(GET|POST|PUT|DELETE)$/;

export default function apiTestMcp(pi: ExtensionAPI) {
	if (!cfg || !cfg.baseUrl || !cfg.loginPath) return; // 未配置静默跳过（同 yunxiao-mcp 模式）

	pi.registerTool({
		name: "api_login",
		label: "测试环境登录",
		description: "用项目配置的账号登录测试环境（token 缓存后自动携带，一般无需手动调）。场景：api_call 返回 401 且 relogin 无效时手工重置会话。约束：仅测试环境（baseUrl 钉死在项目配置），凭据来自 .env。禁止：用它验证生产环境或非本项目环境。",
		parameters: Type.Object({}),
		execute: async () => {
			await login();
			return { content: [{ type: "text", text: "✓ 登录成功，token 已缓存" }] };
		},
	});

	pi.registerTool({
		name: "api_call",
		label: "测试环境接口调用",
		description: `调用测试环境接口做功能实测。场景：验证接口返回是否符合 Case 预期、复现报错。约束：只打测试环境（path 自动拼 ${cfg.baseUrl}，host 不可改）；method 限 GET/POST/PUT/DELETE；返回截 8000 字。禁止：高频批量遍历/压测接口（污染测试数据）、打生产环境。`,
		parameters: Type.Object({
			method: Type.String({ description: "GET/POST/PUT/DELETE" }),
			path: Type.String({ description: "接口路径，如 /api/xxx/list" }),
			body: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "请求体（JSON 对象），GET 可不传" })),
			relogin: Type.Optional(Type.Boolean({ description: "true=强制重新登录再调（401 时用）" })),
			clientId: Type.Optional(Type.String({ description: "端别覆盖：mp=小程序C端 / touch=触屏端。与当前 token 端别不同时自动重登（Case 标注 C 端过滤时传 mp）" })),
		}),
		execute: async (_id, params) => {
			if (!METHOD_OK.test(params.method)) throw new Error(`不支持的方法 ${params.method}`);
			// ponytail: 端别切换——params.clientId 与缓存 token 的 clientId 不一致即重登（C端=mp/B端=touch 同会话并存）
			const want = (params as { clientId?: string }).clientId?.trim();
			const cacheKey = want || "default";
			if (params.relogin || tokenClientId !== cacheKey) token = null;
			const t = await ensureToken();
			tokenClientId = cacheKey;
			const url = cfg!.baseUrl + (params.path.startsWith("/") ? params.path : "/" + params.path);
			const headers: Record<string, string> = {
				"content-type": "application/json",
				[cfg!.tokenHeader ?? "Authorization"]: `${cfg!.tokenPrefix ?? "Bearer "}${t}`,
				"currVersion": "touch_20260910100403", "lang": "zh_CN", "req-type": "json", "zoneId": "UTC+08:00",
			};
			if (uid) headers["userId"] = uid;
			if (mid) headers["merchantId"] = mid;
			const r = await fetch(url, {
				method: params.method, headers,
				body: params.method === "GET" || !params.body ? undefined : JSON.stringify(params.body),
				signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
			});
			const text = (await r.text()).slice(0, 8000);
			return { content: [{ type: "text", text: `HTTP ${r.status}\n${text}` }] };
		},
	});
}
