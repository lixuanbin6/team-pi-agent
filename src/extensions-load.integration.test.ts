// extensions-load.integration.test.ts — pi 1.8 升级批次 3：17 个 bootstrap 扩展加载冒烟 + safe_bash 拦截
//
// 验证（docs/PLAN-SDK-UPGRADE.md 批次 3）：
//   1. 全部 17 个扩展经 DefaultResourceLoader（noExtensions:true + additionalExtensionPaths，
//      与 src/core/agent.ts 同构）在 1.8 下加载无致命错误；未配 env 的扩展静默跳过不阻塞
//   2. registerTool 生效：无条件注册的扩展工具出现在 getActiveToolNames()
//      （browser-mcp/dbx-http-mcp/prd-fetch/tencent-docs-mcp 四个无需任何 env 配置）
//   3. pi-schema 校验替换 TypeBox 后，扩展参数声明（Type.Object/String/Record…）仍被接受——
//      上面工具注册成功本身就证明了 compat 映射接受这些 schema
//   4. safe_bash denylist 拦截仍工作（customTools 包装层，与扩展加载同会话验证）
//
// 隔离目录由 scripts/run-integration.sh extensions 提供。
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { commandAllowed, createSafeBash } from "./security";

const ISO = process.env.PI_WORKFLOWS_ROOT ?? "";
const ISO_OK = Boolean(ISO && ISO.includes("extensions-it"));
if (!ISO_OK) {
  describe.skip("extensions-load 集成（需隔离：scripts/run-integration.sh extensions）", () => { test("未隔离，跳过", () => {}); });
} else {
const AGENT_DIR = process.env.TEAM_PI_AGENT_DIR!;
const REPO = ISO; // 隔离根当 cwd
const EXT_DIR = join(import.meta.dir, "..", "pi-workflows-bootstrap", "extensions");
const allExtensions = readdirSync(EXT_DIR).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).sort()
  .map((f) => join(EXT_DIR, f));

// ---------- 假 LLM（不发起任何真实请求，会话创建即够） ----------
const fakeLLM = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("nf", { status: 404 }) });
const LLM = `http://127.0.0.1:${fakeLLM.port}/v1`;
mkdirSync(AGENT_DIR, { recursive: true });
const m = { id: "m1", name: "m1", api: "openai-completions", provider: "fake", baseUrl: LLM, reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 8192 };
writeFileSync(join(AGENT_DIR, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: LLM, api: "openai-completions", models: [m] } } }));
writeFileSync(join(AGENT_DIR, "models-store.json"), JSON.stringify({ schemaVersion: 1, fake: { models: [m] } }));
writeFileSync(join(AGENT_DIR, "auth.json"), JSON.stringify({ fake: { type: "api_key", key: "k" } }));

const modelRuntime = await ModelRuntime.create({ authPath: join(AGENT_DIR, "auth.json"), modelsPath: join(AGENT_DIR, "models.json"), modelsStorePath: join(AGENT_DIR, "models-store.json"), refreshOnCreate: false });

const settingsManager = SettingsManager.create(REPO, AGENT_DIR);
const resourceLoader = new DefaultResourceLoader({
  cwd: REPO, agentDir: AGENT_DIR, settingsManager,
  noExtensions: true,               // 与 agent.ts:617 同构：pi 自带扩展不加载
  additionalExtensionPaths: allExtensions, // 全部 17 个
  noSkills: true, noContextFiles: true,
});
await resourceLoader.reload();

const policy = { bashDenylist: ["rm -rf", "git push"] };
const sm = SessionManager.create(REPO, join(AGENT_DIR, "sessions-it"));
mkdirSync(join(AGENT_DIR, "sessions-it"), { recursive: true });
// tools 白名单 = kernel 真实形态：角色 tools 显式列出扩展工具名（roles.json 同款，见批次1结论：
// 两版 tools 白名单过滤逻辑逐行一致，扩展工具与 builtin 一视同仁被白名单过滤）
const EXT_TOOLS = ["browser_open", "browser_snapshot", "browser_click", "dbx_tools", "dbx_call", "prd_fetch", "tencent_docs_read", "tencent_docs_create"];
const { session } = await createAgentSession({
  cwd: REPO, tools: ["read", "safe_bash", ...EXT_TOOLS],
  customTools: [createSafeBash(REPO, policy)],
  modelRuntime, resourceLoader, sessionManager: sm,
});

test("17 个扩展全部经 DefaultResourceLoader 加载：无条件注册的工具进 activeTools（registerTool 生效）", () => {
  const names = session.getActiveToolNames();
  // 四个无需 env 配置、工厂体无条件 registerTool 的扩展——它们的工具必须全部在场
  for (const t of EXT_TOOLS) expect(names).toContain(t);
  // customTools 与 builtin 同样在场
  expect(names).toContain("safe_bash");
  expect(names).toContain("read");
  // 未配 env 的扩展（yunxiao/zai/elastic/global/generic/mem0/api-test…）静默跳过：
  // 其工具不在场，但加载过程不抛错（下一条测试验证 loader 诊断）
  expect(names).not.toContain("yunxiao_list_tools");
  expect(names).not.toContain("zai_vision");
});

test("加载诊断：17 个扩展路径无 error 级诊断（缺失文件/加载抛错都会记录）", () => {
  const diagnostics = (resourceLoader as any).extensionsDiagnostics ?? (resourceLoader as any).extensionDiagnostics ?? [];
  const errors = (diagnostics as any[]).filter((d) => d.type === "error" || d.error);
  // 逐条打印便于排障；断言无致命错误
  if (errors.length) console.error("[extensions] diagnostics:", JSON.stringify(errors, null, 1));
  expect(errors.length).toBe(0);
  // 全部 17 个扩展被 loader 接受（extensions 列表含这些路径）
  const loaded = ((resourceLoader as any).extensionsResult?.extensions ?? []) as any[];
  const loadedPaths = loaded.map((e) => String(e.path ?? ""));
  for (const p of allExtensions) expect(loadedPaths.some((x) => x.includes(p.split("/").pop()!))).toBe(true);
});

test("safe_bash denylist 拦截仍工作：deny 命令被拒（ROLE_BOUNDARY），allow 命令正常执行", async () => {
  const def = session.getToolDefinition("safe_bash");
  expect(def).toBeDefined();
  // 1.8 行为注记：bash 工具 exposeSessionEnvironment 默认 true → execute 需要含 sessionManager 的
  // ToolContext（真实链路由引擎传入；safe_bash 包装对 ctx 纯透传，无需适配）
  const tctx = { sessionManager: sm } as any;
  const denied = await def!.execute("t1", { command: "rm -rf /tmp/x" }, undefined, () => {}, tctx);
  expect((denied as any).isError).toBe(true);
  expect(JSON.stringify((denied as any).content)).toContain("ROLE_BOUNDARY");
  const allowed = await def!.execute("t2", { command: "echo ok" }, undefined, () => {}, tctx);
  expect((allowed as any).isError).not.toBe(true);
  expect(JSON.stringify((allowed as any).content)).toContain("ok");
});

test("扩展参数 schema 经 pi-schema 校验可解析（TypeBox compat 映射实证）：dbx_call 参数声明被接受", () => {
  const def = session.getToolDefinition("dbx_call");
  expect(def).toBeDefined();
  // 参数 schema 是 typebox 1.3.27 的 Type.Record(Type.String(), Type.Unknown()) —— pi-schema compat 接受
  expect((def as any).parameters).toBeDefined();
  expect((def as any).parameters["~kind"] ?? (def as any).parameters.type).toBeDefined();
});
}
