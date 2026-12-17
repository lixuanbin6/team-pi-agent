import { createBashToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { resolve as pathResolve, join } from "node:path";

type BashPolicy = { bashAllowlist?: string[]; bashDenylist?: string[] };
// ponytail: docs-only 写守卫——只放行 docs/ 与知识索引；写别的路径直接拒（analyst 类只写文档角色用）
type WritePolicy = { docsOnlyRoot?: string };

// 模式形如 "python3 *es_query*"——按 * 切段，段间按序子串匹配（首段锚开头，末段锚结尾）
function matchesPattern(cmd: string, pattern: string): boolean {
  const parts = pattern.split("*").filter(Boolean);
  if (!parts.length) return true;
  let rest = cmd;
  if (!rest.startsWith(parts[0])) return false;
  rest = rest.slice(parts[0].length);
  for (let i = 1; i < parts.length; i++) {
    const idx = rest.indexOf(parts[i]);
    if (idx < 0) return false;
    rest = rest.slice(idx + parts[i].length);
  }
  return pattern.endsWith("*") || rest.length === 0;
}

export function commandAllowed(command: string, policy: BashPolicy): boolean {
  const cmd = command.trim();
  // denylist 用子串语义（段全部出现即拒），防 "mvn x && git push" 绕过
  if ((policy.bashDenylist ?? []).some((p) => p.split("*").filter(Boolean).every((seg) => cmd.includes(seg)))) return false;
  if (!policy.bashAllowlist?.length) return true;
  // 白名单角色不需要管道/组合；shell 元字符一律拒，避免前缀伪装绕过
  if (/[;&|`$<>\n]/.test(cmd)) return false;
  return policy.bashAllowlist.some((p) => matchesPattern(cmd, p));
}

// ---- DBX 防线（声明式，按角色生效；未配置的角色行为不变）----
// 背景：dbx_execute_query 被归为「只读工具」只拦连接管理，SQL 本身写 insert/update/delete 会照跑并自动 COMMIT；
// 且 DBX 连接清单里混有生产库。出报告类角色配了它 = 名为只读实为可写生产。
// 实现要点：判定前先做词法级清洗（跳过注释与字符串字面量），否则 "-- select\nDELETE" "WITH … DELETE"
// "'a;b'" 这类输入会被首词/分号切分误判（初版实测漏 3 条、误伤 1 条）。
export type DbxPolicy = {
  readOnlySql?: boolean;     // 只放行单条 SELECT / EXPLAIN / WITH…SELECT 类语句，拦 DML/DDL
  denyConnections?: string[]; // 连接名/ID 含这些片段即拒（不区分大小写），如 ["生产", "prod"]
};

const READONLY_HEADS = new Set(["SELECT", "EXPLAIN", "PLAN", "DESC", "DESCRIBE", "SHOW", "WITH"]);
// 只读角色可用的 dbx 工具（显式白名单）。官方 dbx-mcp 暴露 48 个工具，其中大量写类：nacos 发布配置、
//   consul kv put、发 MQ 消息、redis 命令、salesforce 写、加/删连接、事务……这些工具本身不携带 SQL，
//   「没有 SQL 就放行」的默认会让它们全部漏过。只读角色 = 白名单之外一律拒绝。
export const DBX_READONLY_TOOLS = ["dbx_list_connections", "dbx_list_tables", "dbx_describe_table", "dbx_execute_query"];
// 「动词 + SQL 结构」的明确写形态（用于 SELECT 语句内的保险丝；首词判定另算）
const WRITE_SHAPES =
  /\b(INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|DELETE\s+\S+\s+WHERE|MERGE\s+INTO|DROP\s+(TABLE|INDEX|VIEW|USER|SCHEMA|SEQUENCE|FUNCTION|PROCEDURE|TRIGGER|SYNONYM)|ALTER\s+(TABLE|INDEX|SESSION|SYSTEM|USER)|CREATE\s+(TABLE|INDEX|VIEW|USER|SCHEMA|SEQUENCE|FUNCTION|PROCEDURE|TRIGGER|SYNONYM|OR\s+REPLACE)|TRUNCATE\s+TABLE|GRANT\s+\w+\s+TO\b|REVOKE\s+\w+\s+FROM\b|CALL\s+\S+\s*\(|BEGIN\s+(?!SUBSTRING|FOR)|COMMIT\b|ROLLBACK\b|LOCK\s+(TABLE|USER)\b|EXECUTE\s+IMMEDIATE|EXEC\s+IMMEDIATE|INSERT\s+ALL|REPLACE\s+INTO|LOAD\s+DATA|COPY\s+\S+\s+FROM|HANDLER\s+\S+\s+OPEN|DO\s+SLEEP)\b/i;

// 词法清洗：注释替换为空格、字符串字面量替换为占位符（保留长度无关，只需不再含分隔符/关键字）
//   Oracle: --  /* */  q'[…]'  '…'   MySQL: --  #  /* */  /*! */  '…'  "…"  `…`
export function stripSqlLiterals(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    // Oracle：-- 之后必须是空白或行尾才是注释；"--中文" 不是注释（不能把后面的 ; 写语句一起吞掉）
    if (two === "--" && (i + 2 >= n || /\s/.test(sql[i + 2]))) { while (i < n && sql[i] !== "\n") i++; continue; }
    if (two === "/*") { i += 2; while (i < n && sql.slice(i, i + 2) !== "*/") i++; i = Math.min(n, i + 2); out += " "; continue; }
    if (c === "#") { while (i < n && sql[i] !== "\n") i++; continue; }
    if (c === "'" || c === '"' || c === "`") {
      const q = c; i++; out += " ";
      while (i < n) {
        if (sql[i] === "\\" && q !== "`") { i += 2; continue; }             // MySQL 反斜杠转义
        if (sql[i] === q) { if (sql[i + 1] === q) { i += 2; continue; } i++; break; } // '' 转义
        i++;
      }
      out += " ";
      continue;
    }
    // Oracle q'[…]' / q'{…}' / q'X…X'
    const qm = /^q'(.)/i.exec(sql.slice(i, i + 3));
    if (qm) {
      const open = qm[1]; const close = open === "[" ? "]" : open === "(" ? ")" : open === "{" ? "}" : open === "<" ? ">" : open;
      i += 3;
      if (open === close) { while (i < n && sql[i] !== "'") i++; }
      else { while (i < n && sql[i] !== close) i++; i++; }
      i++; out += " ";
      continue;
    }
    out += c; i++;
  }
  return out;
}

// 去掉 WITH 前缀得到主语句（入参是已 strip 注释/字面量的文本）。
// 思路：CTE 的形态固定是  AS [MATERIALIZED] ( 子查询 )。逐个消费「AS ( … )」块；
// 每消费完一块后看下一个非空白字符：逗号 → 还有 CTE，继续；否则其后即主语句。
// 这样不依赖「CTE 名/列清单」的解析，多个逗号分隔的 CTE 自然支持。
function dropWithPrefixes(stmt: string): string {
  const s = stmt;
  // 单趟消费：内层 while 逐个吃「AS ( … )」块（逗号 → i 前进继续走），主体每条路径都会 return——
  // 原先包一层 for(round) 是死结构（体永远 return，round++ 不可达），改 if 消除静态告警。
  if (!/^WITH\b/i.test(s)) return s;
  {
    let i = 4;                       // 跳过 "WITH"
    const n = s.length;
    let consumed = 0;
    while (i < n) {
      // 找下一个 "AS" 关键字（词边界）
      const m = /\bAS\b/i.exec(s.slice(i));
      if (!m) return s;              // 结构异常：原样返回，交上层保守判定
      let j = i + m.index + m[0].length;
      while (j < n && /\s/.test(s[j])) j++;
      if (/^MATERIALIZED\b/i.test(s.slice(j, j + 12))) { j += 12; while (j < n && /\s/.test(s[j])) j++; }
      if (/^NOT\b/i.test(s.slice(j, j + 3))) { j += 3; while (j < n && /\s/.test(s[j])) j++; }
      if (/^MATERIALIZED\b/i.test(s.slice(j, j + 12))) { j += 12; while (j < n && /\s/.test(s[j])) j++; }
      if (s[j] !== "(") return s;    // 不是 AS ( … )：结构异常
      let d = 0;
      while (j < n) {
        if (s[j] === "(") d++;
        else if (s[j] === ")") { d--; if (d === 0) { j++; break; } }
        j++;
      }
      if (d !== 0) return s;         // 括号没闭合
      consumed++;
      while (j < n && /\s/.test(s[j])) j++;
      if (s[j] === ",") { i = j + 1; continue; }   // 下一个 CTE
      return s.slice(j).replace(/^\s+/, "");       // 主语句
    }
    if (!consumed) return s;
    return s;
  }
}

export function dbxSqlAllowed(sql: string, policy: DbxPolicy): { ok: true } | { ok: false; reason: string } {
  if (!policy.readOnlySql) return { ok: true };
  const raw = String(sql ?? "");
  const cleaned = stripSqlLiterals(raw);
  const statements = cleaned.split(";").map((s) => s.trim()).filter(Boolean);
  if (statements.length > 1) return { ok: false, reason: "多语句被拒（只读防线只放行单条 SELECT/EXPLAIN）" };
  const stmt = (statements[0] ?? "").trim();
  if (!stmt) return { ok: false, reason: "空 SQL 被拒" };
  const head = stmt.split(/[\s(]/)[0].toUpperCase();
  if (!READONLY_HEADS.has(head)) return { ok: false, reason: `只读防线：首词 ${head || "(空)"} 不是 SELECT/EXPLAIN，被拒` };
  // 主语句（剥掉 WITH 前缀后）再判一次首词——WITH … DELETE/UPDATE/INSERT 是 Oracle 常见写法，必须拦
  const main = dropWithPrefixes(stmt);
  const mainHead = main.split(/[\s(]/)[0].toUpperCase();
  if (main !== stmt && !/^(SELECT|WITH)$/i.test(mainHead)) {
    return { ok: false, reason: `WITH 尾部接的是 ${mainHead || "(空)"}，不是 SELECT——被拒` };
  }
  // SELECT … FOR UPDATE / INTO OUTFILE 等写语义子句
  if (/\bFOR\s+UPDATE\b/i.test(main) || /\bLOCK\s+IN\s+SHARE\s+MODE\b/i.test(main) || /\bINTO\s+(OUTFILE|DUMPFILE|@)\b/i.test(main) || /\bFOR\s+SHARE\b/i.test(main)) {
    return { ok: false, reason: "SELECT 带写语义子句（FOR UPDATE / LOCK / INTO）被拒" };
  }
  // 写语义片段判定（在清洗后的文本上判，字符串字面量已替换为空格，"SELECT 'update' FROM dual" 不会误伤）。
  //   只认「动词 + SQL 结构」的明确形态；REPLACE()/SETTING/COMMENT_ 这类函数名、列名不算写。
  //   bugfix：初版写成 `if (suspicious)`——那是正则对象（恒真值），只要外层动词命中就无条件拒绝，
  //   实测把 `select REPLACE(NAME,'a','b'), SETTING, COMMENT_ from T_CONFIG` 误杀。必须用 .test()。
  const suspicious = WRITE_SHAPES.test(main);
  if (suspicious) return { ok: false, reason: "只读防线：语句含写语义片段，被拒" };
  return { ok: true };
}

// ---- 全局 MCP 接入（~/.pi/agent/mcp.json 的 stdio server 接进内核会话）----
// 内核建会话用 noExtensions:true，pi 自带的 mcp 加载器在内核会话里不生效；这里把全局配置里
// 「可安全接入」的 stdio server 挑出来交给 extensions/global-mcp.ts。
// 规则：只接 type=stdio（http/远程 server 需要 headers 凭据，不在此通道透传）；
//      enabled 显式为 false 的跳过；directTools 缺省为空（= 该 server 不直出任何工具）。
export interface GlobalMcpServer { name: string; command: string; args: string[]; directTools: string[] }
export function pickGlobalMcpServers(cfg: unknown): GlobalMcpServer[] {
  const servers = (cfg as { mcpServers?: Record<string, unknown> })?.mcpServers;
  if (!servers || typeof servers !== "object") return [];
  const out: GlobalMcpServer[] = [];
  for (const [name, raw] of Object.entries(servers)) {
    const s = raw as Record<string, unknown>;
    if (!s || typeof s !== "object") continue;
    if (s.enabled === false) continue;
    if (s.type !== "stdio") continue; // http/sse 等远程 server 不走此通道（凭据不透传）
    if (typeof s.command !== "string" || !s.command.trim()) continue;
    const dt = s.directTools;
    const directTools = Array.isArray(dt) ? dt.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()) : [];
    out.push({ name, command: s.command, args: Array.isArray(s.args) ? s.args.map(String) : [], directTools });
  }
  return out;
}

export function dbxConnectionAllowed(target: string | undefined, policy: DbxPolicy): { ok: true } | { ok: false; reason: string } {
  if (!policy.denyConnections?.length) return { ok: true };
  const name = String(target ?? "");
  const hit = policy.denyConnections.find((frag) => name.toLowerCase().includes(frag.toLowerCase()));
  return hit ? { ok: false, reason: `连接「${name}」命中禁用片段「${hit}」（本角色只连测试库）` } : { ok: true };
}

// 一次工具调用的总判定：连接先判，再判 SQL。返回 null = 放行
export function dbxCallBlocked(toolName: string, params: Record<string, unknown>, policy: DbxPolicy): string | null {
  if (!/^dbx_/.test(toolName)) return null;
  // 纯枚举工具（列连接清单）不连任何库：不要求 connection_name。否则只读角色连「有哪些库」都看不到，
  // 实测 dbx_list_connections 被误拦、riskbot 无法完成连接认知。
  const isEnumerateOnly = toolName === "dbx_list_connections";
  // 白名单优先：只读角色只认这 4 个工具，其余（含一切写类）一律拒——不依赖「工具是否携带 SQL」的推断
  if (policy.readOnlySql && !DBX_READONLY_TOOLS.includes(toolName)) {
    return `只读防线：${toolName} 不在只读角色可用工具白名单内，被拒`;
  }
  const name = params.connection_name as string | undefined;
  const id = params.connection_id as string | undefined;
  if (!isEnumerateOnly) {
    const conn = dbxConnectionAllowed(name ?? id ?? "", policy);
    if (!conn.ok) return conn.reason;
  // 连接身份不可判定时拒绝：只传 connection_id（纯 UUID，名字里没有「生产」字样）绕过连接防线。
  //   denyConnections 命中靠的是名字片段；ID 是不透明的，必须要求带 connection_name。
  if (policy.denyConnections?.length && !name?.trim()) {
    return `只读防线：请用 connection_name 指定数据库连接（仅传 connection_id 无法确认是否为测试库）`;
  }
  }
  const carriesSql = /execute|query|batch|show/i.test(toolName);
  const sql = String(params.sql ?? params.query ?? params.statement ?? "");
  if (carriesSql && sql) {
    const r = dbxSqlAllowed(sql, policy);
    if (!r.ok) return r.reason;
  }
  // 事务/会话类工具对只读角色无意义，且 open_session 可钉到任意连接——一并拒
  if (policy.readOnlySql && /transaction|open_session|close_session/i.test(toolName)) {
    return `只读防线：${toolName} 对只读角色无意义，被拒`;
  }
  return null;
}

// ---- NACOS 防线（G1-C 遗留：analyst 等 readOnly 角色持 nacos_call，可达 publish_config 发布线上配置）----
// generic-mcp 的 <name>_call 是透传网关：写类操作以 tool 参数传入，工具表里没有独立条目——表级删除
// 只能整删网关（连带查询一起没了）。引擎对 extension/MCP 工具的 tools 白名单不拦 codemode/tool-search
// 旁路，故不用表级过滤，按 dbx 防线同款在 tool_call 层硬拦：readOnly 角色保留网关，只放行显式只读
// 白名单，白名单之外（写类 + 未知工具，含 nacos 服务端未来新增的写接口）fail-closed 一律拒绝。
export const NACOS_READONLY_TOOLS = [
  "list_namespaces", "list_configs", "get_config", "get_history",
  "list_services", "get_service_instances", "list_subscribers",
]; // 与 nacos-mcp server.py 的只读工具清单 1:1 对齐；publish_config 是唯一的写操作
// 白名单来源锚定（批次 1 审查项 / BATCH-EXEC 任务 2.8）：来源做成可校验、可审计——机器可读快照在本仓库
// docs/nacos-mcp-tools.snapshot.json（含来源路径/获取方式/获取日期，从 server.py TOOLS 数组逐字转录），
// 一致性由 src/security.test.ts 的「nacos 白名单来源锚定」测试比对；改白名单必须显式同步快照+测试，
// 服务端新增工具不会静默进白名单（fail-closed 保持）。
export const NACOS_READONLY_TOOLS_SOURCE = {
  server: "nacos-mcp",
  manifest: "docs/nacos-mcp-tools.snapshot.json", // 仓库内离线快照（机器可读，含取证元数据）
  upstream: "/Users/lixb/workspace/nacos-mcp/server.py", // server 源码 TOOLS 数组（tools/list 同源）
  method: "读取 server.py TOOLS 数组逐字转录（快照时不发起网络调用）",
  fetchedAt: "2026-12-10",
} as const;
export function nacosCallBlocked(toolName: string, params: Record<string, unknown>): string | null {
  if (toolName !== "nacos_call") return null; // nacos_list / 其他 generic 网关 / 非只读角色路径均不受影响
  const target = String(params.tool ?? "").trim();
  if (!target) return "只读防线：nacos_call 未指定目标工具名，被拒"; // fail-closed：缺参不放行
  if (NACOS_READONLY_TOOLS.includes(target)) return null;
  return `只读防线：nacos 目标工具 ${target} 不在只读白名单（发布/修改配置等写操作本角色禁用），被拒`;
}

export function createSafeBash(cwd: string, policy: BashPolicy) {
  const base = createBashToolDefinition(cwd);
  const safe: any = {
    ...base,
    name: "safe_bash",
    label: "Safe Bash",
    description: `${base.description} Commands are restricted by the active role policy.`,
    async execute(id: string, params: { command: string; timeout?: number }, signal: AbortSignal | undefined, onUpdate: any, ctx: any) {
      if (!commandAllowed(params.command, policy)) return {
        content: [{ type: "text", text: `ROLE_BOUNDARY: bash command rejected: ${params.command}` }],
        details: {}, isError: true,
      };
      return base.execute(id, params, signal, onUpdate, ctx);
    },
  };
  return safe;
}

export function createSafeWrite(cwd: string, policy: WritePolicy) {
  const base = createWriteToolDefinition(cwd) as any;
  if (!policy.docsOnlyRoot) return base; // 未配守卫 = 原生 write
  const root = policy.docsOnlyRoot;
  const allowed = (p: string) => {
    const r = pathResolve(p.startsWith("/") ? p : join(root, p)); // 相对路径相对守卫根（=工具 cwd）解析，防 Node CWD 漂移误拒
    return r.startsWith(`${pathResolve(join(root, "docs"))}/`) || r === pathResolve(join(root, "docs")) || /knowledge[\\/]_index\.md$/.test(r);
  };
  const safe: any = { ...base, name: "safe_write", label: "Safe Write" };
  safe.execute = (id: string, params: { path: string }, signal: AbortSignal | undefined, onUpdate: any, ctx: any) => {
    if (!allowed(params.path)) return {
      content: [{ type: "text", text: `ROLE_BOUNDARY: write 拒绝 ${params.path}——本角色只允许写 docs/ 目录与 knowledge/_index.md。把方案写成 docs/ 下的文档。` }],
      details: {}, isError: true,
    };
    return base.execute(id, params, signal, onUpdate, ctx);
  };
  return safe;
}
