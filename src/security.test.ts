import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { commandAllowed, dbxSqlAllowed, dbxCallBlocked, nacosCallBlocked, pickGlobalMcpServers, NACOS_READONLY_TOOLS, NACOS_READONLY_TOOLS_SOURCE } from "./security";

const reviewer = { bashAllowlist: ["mvn *", "git diff*", "git log*", "git status*"] };
const developer = { bashDenylist: ["git push*", "git reset --hard*", "rm -rf*"] };

test("reviewer only runs one allowlisted command", () => {
  expect(commandAllowed("mvn compile -pl service-mall", reviewer)).toBe(true);
  expect(commandAllowed("git diff --stat", reviewer)).toBe(true);
  expect(commandAllowed("mvn compile; rm -rf /", reviewer)).toBe(false);
  expect(commandAllowed("curl example.com", reviewer)).toBe(false);
});

test("developer denylist is detected anywhere in shell input", () => {
  expect(commandAllowed("mvn compile", developer)).toBe(true);
  expect(commandAllowed("mvn compile && git push origin main", developer)).toBe(false);
  expect(commandAllowed("echo $(rm -rf /)", developer)).toBe(false);
});

test("infix wildcard matches es_query path after ~", () => {
  const ops = { bashAllowlist: ["python3 *es_query*", "git log*"] };
  expect(commandAllowed("python3 ~/.pi/workspaces/pi-workflows/agents/ops-agent/scripts/es_query.py x --from 30m", ops)).toBe(true);
  expect(commandAllowed("python3 /tmp/evil.py", ops)).toBe(false);
});

// ---- DBX 只读防线（riskbot 等出报告角色）----
const ro = { readOnlySql: true, denyConnections: ["生产", "prod"] };
const unset = {}; // 未配置策略的角色：行为必须不变

test("dbx readonly: SELECT / EXPLAIN / WITH / SHOW pass", () => {
  for (const sql of [
    "SELECT * FROM T_CUSTOMER_0 WHERE ROWNUM <= 5",
    "explain plan for SELECT * FROM T_CUSTOMER_0 WHERE SHOP_ID = :1",
    "EXPLAIN ANALYZE select count(*) from t_order_0",
    "WITH x AS (SELECT 1 a FROM dual) SELECT a FROM x",
    "show tables",
    "  select\n  1\nfrom dual",
  ]) expect(dbxSqlAllowed(sql, ro).ok).toBe(true);
});

test("dbx readonly: DML / DDL / CALL are rejected", () => {
  for (const sql of [
    "DELETE FROM T_CUSTOMER_0",
    "delete from t where id = 1",
    "UPDATE T_CUSTOMER_0 SET NAME = 'x'",
    "insert into t values (1)",
    "MERGE INTO t USING s ON (t.id = s.id)",
    "DROP TABLE T_CUSTOMER_0",
    "truncate table t",
    "alter table t add c number",
    "CREATE INDEX i ON t(c)",
    "GRANT DBA TO public",
    "CALL pkg.proc(1)",
    "BEGIN NULL; END;",
    "LOCK TABLE t IN EXCLUSIVE MODE",
  ]) expect(dbxSqlAllowed(sql, ro).ok).toBe(false);
});

test("dbx readonly: comment / multi-statement / write-flavoured SELECT tricks are rejected", () => {
  const tricks = [
    "/* select */ DELETE FROM t",                 // 注释伪装
    "/*+ hint */ update t set a = 1",
    "-- select\nDELETE FROM t",                    // 行注释伪装
    "/*!50000 DELETE FROM t */",                   // MySQL 执行注释
    "# select\nDROP TABLE t",                      // MySQL # 注释
    "SELECT 1; DELETE FROM t",                    // 多语句
    "select 1;\nupdate t set a=1",
    "SELECT * FROM t FOR UPDATE",                 // SELECT 写语义子句
    "SELECT * FROM t FOR UPDATE WAIT 5",
    "select * from t where rowid in (select rowid from t) for update",
    "SELECT * FROM t INTO OUTFILE '/tmp/x'",      // 写文件
    "WITH d AS (SELECT 1 FROM dual) DELETE FROM t",
    "WITH s AS (SELECT 1 id FROM dual) UPDATE t SET a = 1 WHERE id IN (SELECT id FROM s)",
    "WITH s AS (SELECT 1 id FROM dual) INSERT INTO t SELECT * FROM s",
  ];
  for (const sql of tricks) expect(dbxSqlAllowed(sql, ro).ok).toBe(false);
});

test("dbx readonly: comment-wrapped SELECT still passes (no false rejection)", () => {
  for (const sql of [
    "/* ordered */ SELECT * FROM t WHERE ROWNUM < 3",
    "select /*+ FIRST_ROWS */ * from t where rownum <= 2",
    "-- 查执行计划\nSELECT * FROM t WHERE ROWNUM <= 1",
    "SELECT 'a;b' FROM dual",                      // 字符串字面量里的分号不应当作多语句
    "select * from v_x; -- trailing comment ; update t set a = 1",  // "-- " 至行尾都是注释：合法只读，不得误伤
    "select * from v_x -- Chinese注释后的内容也在同一行注释里\n",
  ]) expect(dbxSqlAllowed(sql, ro).ok).toBe(true);
});

test("dbx connection guard: production is rejected, test connections pass", () => {
  expect(dbxCallBlocked("dbx_execute_query", { connection_name: "dws (生产)", sql: "select 1" }, ro)).toContain("生产");
  expect(dbxCallBlocked("dbx_execute_query", { connection_name: "dwS (PROD)", sql: "select 1" }, ro)).toContain("prod");
  expect(dbxCallBlocked("dbx_execute_query", { connection_name: "prod-oracle", sql: "select 1" }, ro)).toContain("prod");
  // 连接拒在 SQL 之前：生产库上连 SELECT 也不行
  expect(dbxCallBlocked("dbx_execute_query", { connection_name: "dws (生产)", sql: "DELETE FROM t" }, ro)).toContain("生产");
  // 描述/列表类工具同样受连接防线约束
  expect(dbxCallBlocked("dbx_describe_table", { connection_name: "dws (生产)", table: "T" }, ro)).toContain("生产");
  expect(dbxCallBlocked("dbx_execute_query", { connection_name: "service_core", sql: "select 1 from dual" }, ro)).toBeNull();
  expect(dbxCallBlocked("dbx_execute_query", { connection_name: "service_platform", sql: "explain plan for select 1 from dual" }, ro)).toBeNull();
  expect(dbxCallBlocked("dbx_describe_table", { connection_name: "service_core", table: "T_CUSTOMER_0" }, ro)).toBeNull();
  expect(dbxCallBlocked("dbx_list_tables", { connection_name: "service_core" }, ro)).toBeNull();
});

test("dbx connection guard: opaque connection_id alone cannot bypass the connection guard", () => {
  // 连接身份不可判定（只给 UUID）→ 拒。否则可绕过「只连测试库」
  expect(dbxCallBlocked("dbx_execute_query", { connection_id: "a43b3af7-57e3-49f6-acac-bbda7664f58a", sql: "select 1" }, ro)).toContain("connection_name");
  expect(dbxCallBlocked("dbx_execute_query", { connection_id: "04908f3b-0db0-46c7-87b0-f6839ec82fd5", sql: "select 1" }, ro)).toContain("connection_name");
  expect(dbxCallBlocked("dbx_describe_table", { connection_id: "a43b3af7-57e3-49f6-acac-bbda7664f58a", table: "T" }, ro)).toContain("connection_name");
  // 没带任何连接参数 → 同样不可判定
  expect(dbxCallBlocked("dbx_execute_query", { sql: "select 1" }, ro)).toContain("connection_name");
  // 未配置策略的角色不受影响（保持旧行为）
  expect(dbxCallBlocked("dbx_execute_query", { connection_id: "a43b3af7-57e3-49f6-acac-bbda7664f58a", sql: "select 1" }, unset)).toBeNull();
});

test("dbx readonly: write SQL on a test connection is rejected", () => {
  const r = dbxCallBlocked("dbx_execute_query", { connection_name: "service_core", sql: "UPDATE T_CUSTOMER_0 SET A = 1" }, ro);
  expect(r).toContain("只读防线");
  expect(dbxCallBlocked("dbx_execute_and_show", { connection_name: "service_core", sql: "delete from t" }, ro)).toContain("只读防线");
  expect(dbxCallBlocked("dbx_execute_batch", { connection_name: "service_core", sql: "insert into t values(1)" }, ro)).toContain("只读防线");
  expect(dbxCallBlocked("dbx_begin_transaction", { session_id: "s1" }, ro)).toContain("只读防线");
  expect(dbxCallBlocked("dbx_open_session", { connection_name: "service_core" }, ro)).toContain("只读防线");
});

test("dbx guard: roles without policy keep the old behaviour", () => {
  expect(dbxCallBlocked("dbx_execute_query", { connection_name: "dws (生产)", sql: "DELETE FROM t" }, unset)).toBeNull();
  expect(dbxCallBlocked("dbx_execute_query", { connection_name: "service_core", sql: "UPDATE t SET a = 1" }, unset)).toBeNull();
  expect(dbxCallBlocked("dbx_begin_transaction", { session_id: "s1" }, unset)).toBeNull();
  expect(dbxSqlAllowed("DELETE FROM t", unset).ok).toBe(true);
});

test("dbx guard: non-dbx tools are never touched", () => {
  expect(dbxCallBlocked("prodlog_search", { index: "logs-spring_logs_hlk*" }, ro)).toBeNull();
  expect(dbxCallBlocked("read", { path: "docs/x.md" }, ro)).toBeNull();
});

// 说明：pg_sleep / set_config / DBMS_LOCK / UTL_INADDR 是「有副作用的函数调用」而非写语句，与查执行计划用的
// DBMS_XPLAN.DISPLAY 同形，语句级规则无法干净区分——交由数据库账号权限约束，不在本防线职责内。
test("dbx readonly: dialect-specific write syntax is rejected (Oracle / MySQL / PG)", () => {
  const writes = [
    "INSERT /*+ APPEND */ INTO t SELECT * FROM s",
    "INSERT ALL INTO t VALUES (1) INTO t VALUES (2) SELECT 1 FROM dual",   // Oracle 多表插入
    "MERGE INTO t USING s ON (t.id = s.id) WHEN MATCHED THEN UPDATE SET t.a = s.a",
    "UPDATE /*+ PARALLEL */ t SET a = 1 WHERE rownum <= 10",
    "DELETE t WHERE id = 1",                                              // Oracle 可省 FROM
    "DELETE /*+ INDEX(t) */ FROM t WHERE id = 1",
    "TRUNCATE TABLE t", "DROP TABLE t PURGE", "ALTER TABLE t ADD (c NUMBER)",
    "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY'",                         // 改会话状态
    "EXECUTE IMMEDIATE 'DROP TABLE t'",
    "REPLACE INTO t VALUES (1)",                                          // MySQL
    "INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 1",             // MySQL
    "LOAD DATA INFILE '/tmp/x' INTO TABLE t",                             // MySQL
    "DO SLEEP(5)", "HANDLER t OPEN", "USE production_db",                  // MySQL
    "COPY t FROM '/tmp/x'",                                               // PG
    "SELECT * FROM v$session FOR UPDATE",
    "GRANT SELECT ON t TO public", "CREATE USER u IDENTIFIED BY p",
    "COMMENT ON TABLE t IS 'x'",
    "ANALYZE TABLE t COMPUTE STATISTICS",
    "LOCK TABLE t IN EXCLUSIVE MODE NOWAIT",
    "FLASHBACK TABLE t TO TIMESTAMP (SYSDATE - 1)",
    "SET TRANSACTION READ WRITE",
    "SELECT * FROM t FOR UPDATE SKIP LOCKED",
    "SELECT * FROM t FOR UPDATE NOWAIT",
  ];
  for (const sql of writes) expect(dbxSqlAllowed(sql, ro).ok).toBe(false);
});

test("dbx readonly: legitimate read-only query shapes still pass (no false rejection)", () => {
  const reads = [
    "select count(*) from T_CUSTOMER_0 where SHOP_ID = :shopId and CREATE_TIME >= sysdate - 15",
    "SELECT /*+ INDEX(T_CUSTOMER_0 IDX_SHOP) PARALLEL(4) */ * FROM T_CUSTOMER_0 t WHERE t.SHOP_ID = 1",
    "EXPLAIN PLAN FOR SELECT * FROM T_CUSTOMER_0 WHERE SHOP_ID = 1 AND CREATE_TIME > SYSDATE - 15",
    "SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, NULL, 'ALL'))",          // 看执行计划的正式姿势
    "SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY_CURSOR(null, null, 'ALLSTATS LAST'))",
    "with base as (select shop_id, count(*) c from T_CONSUME_0 group by shop_id) select * from base where c > 10",
    "WITH a AS (SELECT 1 id FROM dual), b AS (SELECT 2 id FROM dual) SELECT id FROM a UNION ALL SELECT id FROM b",
    "select t.NAME, 'insert update; delete' as label, t.MEMO from T_SHOP t where rownum <= 20",  // 字符串里的写动词
    "select * from T_LOG where ACTION = 'UPDATE' and METHOD = 'DELETE FROM'",
    "select REPLACE(NAME, 'a', 'b'), SETTING, COMMENT_ from T_CONFIG",
    "select * from user_tab_columns where table_name = 'T_CUSTOMER_0' order by column_id",
    "select index_name, status from user_indexes where table_name = 'T_CUSTOMER_0'",
    "select /* gather plan */ * from v$sql where sql_text like '%T_CUSTOMER_0%' and rownum <= 5",
    "show parameter optimizer",
    "SELECT * FROM V$SQL WHERE PARSING_SCHEMA_NAME = 'SERVICE_CORE' AND ELAPSED_TIME / DECODE(EXECUTIONS,0,1,EXECUTIONS) > 10000000",
    "select sql_id, child_number, executions, elapsed_time, cpu_time, buffer_gets, rows_processed from v$sql where elapsed_time > 1e7 order by elapsed_time desc",
  ];
  for (const sql of reads) expect(dbxSqlAllowed(sql, ro).ok).toBe(true);
});

test("dbx readonly: mixed-case, leading whitespace and BOM-like prefixes", () => {
  expect(dbxSqlAllowed("\n\t  DeLeTe FROM t", ro).ok).toBe(false);
  expect(dbxSqlAllowed("  \n update t set a=1", ro).ok).toBe(false);
  expect(dbxSqlAllowed("   select 1 from dual   ", ro).ok).toBe(true);
  expect(dbxSqlAllowed("\ufeffSELECT 1 FROM dual", ro).ok).toBe(true);
});

test("dbx readonly: empty / whitespace-only / comment-only SQL is rejected", () => {
  for (const sql of ["", "   ", ";", "-- only a comment", "/* only */", "\n\n"]) expect(dbxSqlAllowed(sql, ro).ok).toBe(false);
});

// ---- 官方 dbx-mcp（stdio）工具面：48 个工具，只读角色 = 显式白名单 ----
test("dbx readonly: official dbx-mcp write tools are rejected by the explicit allowlist", () => {
  const ro = { readOnlySql: true, denyConnections: ["生产", "prod"] };
  // 不携带 SQL 的写类/管理类工具——旧防线「没有 SQL 就放行」会全部漏过
  const writes = [
    "dbx_add_connection", "dbx_remove_connection", "dbx_duplicate_connection",
    "dbx_nacos_publish_config", "dbx_nacos_delete_config", "dbx_nacos_rollback_config", "dbx_nacos_register_instance", "dbx_nacos_deregister_instance",
    "dbx_consul_kv_put", "dbx_consul_kv_delete", "dbx_consul_set_maintenance",
    "dbx_send_message", "dbx_execute_redis_command", "dbx_execute_batch", "dbx_execute_and_show",
    "dbx_open_session", "dbx_begin_transaction", "dbx_commit_transaction", "dbx_rollback_transaction",
    "dbx_salesforce_prepare_write", "dbx_salesforce_apply_write",
    "dbx_query", // 官方新增的裸查询入口：绕过 execute_query 的名字，必须一并拦
  ];
  for (const tool of writes) {
    expect(dbxCallBlocked(tool, { connection_name: "service_core" }, ro)).not.toBeNull();
  }
  // 只读工具 + 测试库 + SELECT：放行
  for (const tool of ["dbx_list_connections", "dbx_list_tables", "dbx_describe_table"]) {
    expect(dbxCallBlocked(tool, { connection_name: "service_core" }, ro)).toBeNull();
  }
  expect(dbxCallBlocked("dbx_execute_query", { connection_name: "service_core", sql: "select 1 from dual" }, ro)).toBeNull();
  expect(dbxCallBlocked("dbx_execute_query", { connection_name: "service_core", sql: "EXPLAIN PLAN FOR select count(*) from T_CUSTOMER_0" }, ro)).toBeNull();
  // 白名单内的写 SQL 仍然被拦（白名单只是工具级，SQL 级防线照常）
  expect(dbxCallBlocked("dbx_execute_query", { connection_name: "service_core", sql: "delete from T_CUSTOMER_0" }, ro)).toMatch(/只读防线/);
  // 非 dbx 工具不受影响；未配 readOnlySql 的角色不启用白名单（现有 developer/pi 行为不变）
  expect(dbxCallBlocked("read", { path: "/etc/hosts" }, ro)).toBeNull();
  expect(dbxCallBlocked("dbx_execute_batch", { connection_name: "service_core", sql: "select 1" }, { readOnlySql: false })).toBeNull();
});

// ---- 全局 mcp.json → 内核可接入的 stdio server ----
test("pickGlobalMcpServers: only enabled stdio servers are admitted, directTools defaults to none", () => {
  const cfg = {
    mcpServers: {
      dbx: { type: "stdio", command: "/Users/u/.dbx/bin/dbx-mcp", directTools: ["dbx_execute_query", " ", 42] },
      browser: { type: "stdio", command: "/usr/local/bin/agent-browser", args: ["mcp"], exposure: "direct" },
      legacyHttp: { type: "http", url: "http://127.0.0.1:5225/mcp", headers: { Authorization: "Bearer secret" }, directTools: ["x"] },
      disabledOne: { type: "stdio", command: "/bin/false", enabled: false },
      noCommand: { type: "stdio", args: ["x"] },
    },
  };
  const out = pickGlobalMcpServers(cfg);
  expect(out.map((s) => s.name)).toEqual(["dbx", "browser"]);
  expect(out[0]).toEqual({ name: "dbx", command: "/Users/u/.dbx/bin/dbx-mcp", args: [], directTools: ["dbx_execute_query"] });
  expect(out[1].directTools).toEqual([]); // 没配名单 = 不直出任何工具
  // 远程 server 的凭据绝不进入此通道
  expect(JSON.stringify(out)).not.toContain("secret");
  // 畸形输入
  for (const bad of [null, undefined, 42, "x", {}, { mcpServers: [] }, { mcpServers: { a: null } }]) expect(pickGlobalMcpServers(bad)).toEqual([]);
});

test("dbx readonly: list_connections is enumeration-only and needs no connection_name", () => {
  const ro = { readOnlySql: true, denyConnections: ["生产", "prod"] };
  // 实测缺陷：riskbot 调 dbx_list_connections 被要求 connection_name 而误拦，连「有哪些库」都看不到
  expect(dbxCallBlocked("dbx_list_connections", {}, ro)).toBeNull();
  // 连库工具仍然要求显式 connection_name（防 connection_id 绕过）
  expect(dbxCallBlocked("dbx_list_tables", {}, ro)).toMatch(/connection_name/);
  expect(dbxCallBlocked("dbx_execute_query", { sql: "select 1" }, ro)).toMatch(/connection_name/);
  // 显式指向生产库的枚举以外调用仍然被拒
  expect(dbxCallBlocked("dbx_execute_query", { connection_name: "dws (生产)", sql: "select 1" }, ro)).toMatch(/生产/);
});
// ---- NACOS 防线（G1-C 遗留：readOnly 角色经 nacos_call 可达 publish_config）----
// nacos_call 是 generic-mcp 的透传网关，写类操作以 tool 参数传入；只读白名单对齐 nacos-mcp server.py
// 的 7 个查询工具，白名单之外（写类+未知）fail-closed 硬拒。判定与角色无关（角色门在 nacosGuardForRole）。
test("nacos readonly: 7 个查询工具放行（与 server.py 清单 1:1）", () => {
  for (const target of ["list_namespaces", "list_configs", "get_config", "get_history", "list_services", "get_service_instances", "list_subscribers"]) {
    expect(nacosCallBlocked("nacos_call", { tool: target })).toBeNull();
    expect(nacosCallBlocked("nacos_call", { tool: ` ${target} ` })).toBeNull(); // 首尾空白容忍
  }
});

test("nacos readonly: publish_config 与未知/缺参工具 fail-closed 硬拒", () => {
  expect(nacosCallBlocked("nacos_call", { tool: "publish_config" })).toMatch(/只读防线/);
  expect(nacosCallBlocked("nacos_call", { tool: "publish_config" })).toContain("publish_config");
  expect(nacosCallBlocked("nacos_call", { tool: "restart_instance" })).toMatch(/不在只读白名单/); // 服务端未来新增写接口默认拒
  expect(nacosCallBlocked("nacos_call", { tool: "  " })).toMatch(/未指定目标工具名/);
  expect(nacosCallBlocked("nacos_call", {})).toMatch(/未指定目标工具名/);
});

test("nacos guard 只认 nacos_call 网关：nacos_list / 其他 generic 网关不受影响（非只读角色路径不变）", () => {
  expect(nacosCallBlocked("nacos_list", {})).toBeNull();
  expect(nacosCallBlocked("api_test_call", { tool: "publish_config" })).toBeNull();
  expect(nacosCallBlocked("read", { path: "x" })).toBeNull();
});

// ---- 白名单来源锚定（批次 1 审查项 / BATCH-EXEC 任务 2.8）：白名单与机器可读清单可校验、可审计 ----
// 快照在仓库内 docs/nacos-mcp-tools.snapshot.json（从 nacos-mcp server.py TOOLS 数组逐字转录，离线快照，
// 不发起任何网络调用）；服务端将来新增/变更工具时，改白名单必须显式改快照+这里的硬编码七元组（防静默漂移）。
test("nacos 白名单来源锚定：恰为 7 个具名工具，与具名来源常量、仓库内快照三方一致", () => {
  // ① 硬编码断言：白名单恰为这 7 个（任何增删都会打红这条测试，迫使显式评审）
  expect([...NACOS_READONLY_TOOLS].sort()).toEqual([
    "get_config", "get_history", "get_service_instances", "list_configs",
    "list_namespaces", "list_services", "list_subscribers",
  ]);
  expect(NACOS_READONLY_TOOLS).toHaveLength(7);
  // ② 来源常量完备：server 名/快照路径/上游路径/获取方式/获取日期都有且非空
  expect(NACOS_READONLY_TOOLS_SOURCE.server).toBe("nacos-mcp");
  for (const k of ["manifest", "upstream", "method", "fetchedAt"] as const) {
    expect(String((NACOS_READONLY_TOOLS_SOURCE as Record<string, unknown>)[k]).trim()).not.toBe("");
  }
  // ③ 白名单 vs 仓库内机器可读快照：只读集合 1:1；写类工具一个都不在白名单内
  const snap = JSON.parse(readFileSync(join(import.meta.dir, "..", "docs", "nacos-mcp-tools.snapshot.json"), "utf8")) as {
    server: string; source: { fetchedAt: string; method: string; symbol: string };
    tools: { name: string; access: "read" | "write" }[]; readOnlyTools: string[]; writeTools: string[];
  };
  expect(snap.server).toBe(NACOS_READONLY_TOOLS_SOURCE.server);
  expect(snap.readOnlyTools).toHaveLength(7);
  expect([...NACOS_READONLY_TOOLS].sort()).toEqual([...snap.readOnlyTools].sort());
  // 快照自身完备：每个工具都有归属，且只读/写分类与清单一致（快照被手改坏也能被发现）
  const names = snap.tools.map((t) => t.name);
  expect(new Set(names).size).toBe(names.length); // 无重复
  expect(names.sort()).toEqual([...snap.readOnlyTools, ...snap.writeTools].sort());
  for (const w of snap.writeTools) expect(NACOS_READONLY_TOOLS).not.toContain(w); // publish_config 等写操作永不入白名单
  for (const t of snap.tools) expect(t.access === "read" ? NACOS_READONLY_TOOLS.includes(t.name) : !NACOS_READONLY_TOOLS.includes(t.name)).toBe(true);
  // 取证元数据快照与常量同源（日期格式 + 转录方式说明）
  expect(snap.source.fetchedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(snap.source.symbol).toBe("TOOLS");
});
