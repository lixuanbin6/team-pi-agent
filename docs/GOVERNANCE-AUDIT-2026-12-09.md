# 治理体检报告（G0）：逐角色×工具×硬编码 全量核对

> 体检日期：2026-12-09；基线 main @ 4d3b932；只读调查未改任何文件。
> 本报告是 PLAN-AGENT-GOVERNANCE.md G1 的前置输入，修复清单以本报告为准。

## 关键新发现（超出既有诊断）

1. **`submit_review` 是幽灵工具**：developer 声明且带 ask:true（会弹确认卡），prompt 强制调用——但全仓+node_modules 零注册。
2. **zread 名不匹配**：analyst 声明 `zread_call/zread_list_tools`，连接器实际注册名是 `zai_call/zai_list_tools`（PREFIX=zai）——幽灵。
3. **hlk-touch / mop-be-parent / monitor 三个项目 0 个 MCP 启用**：这三个项目里所有角色声明的外部工具全部缺失（alignToolDecls 注入「不可用」提示，prompt 仍在承诺）——**PLAN-FE-BE-WORKFLOW 的 fe-developer 落地前必须先给 hlk-touch 配置 MCP**。
4. **ops 的 ES 查询靠 bash curl 直连**：prompt 承诺查 ES 日志但未声明任何 testlog_* 工具——修复路径明确：声明 testlog_* ×4 → 撤 bash。
5. **明文 secret**：runtime workspace.json 的 wecomChannels 含明文 botId+secret；apiTest.extraBody 含 sn/userId——迁 env。
6. **readOnly 语义名不副实**：该标志仅两处生效（write→safe_write、全局会话边界文案），不拦 nacos/dbx/bash。
7. **反向幽灵**：yunxiao_create_comment 已注册但无角色声明。
8. **双拷贝漂移实证**：runtime logbot 比 bootstrap 多 write；dbx-native-mcp.ts、global-mcp.ts 仓库/运行时不一致。
9. **事实基数修正**：roles.json 实为 12 角色（非 13）。

## 维度 1：逐角色四表交叉核对（摘要表）

| 角色 | 幽灵工具 | readOnly 矛盾 | bash 形态 |
|---|---|---|---|
| analyst | mem0_search、zread_*×2 | ⚠️ nacos_call→publish_config 可写无闸 | 无 bash |
| explorer | mem0_search | 无 | 无 bash |
| developer | **submit_review**、mem0_search；prompt 强制不存在的 codegraph_impact/callers | 无 | bash{ask}+denylist 6 条（mvn/pnpm/git push feature/grep/curl） |
| reviewer | mem0_search | ⚠️ **bash 全开放**（实际跑 JAVA_HOME=…jdk-1.8 + mvn -Dtest= + git diff/log + explain） | 全开放 |
| ops | mem0_search；prompt 承诺 ES 但未声明工具 | ⚠️ bash 全开放（实际 curl ES） | 全开放 |
| tester | mem0_search | 无 | 无 bash |
| pi | mem0_search | ⚠️ dbx_execute_query 无防线 | bash 裸 |
| logbot | 无 | 无（runtime 版 bootstrap 落后） | 无 bash |
| assistant | 无 | 无 | 无 bash |
| common-develop | codegraph×4 全幽灵、mem0_search、nacos_call | 无 | bash{ask}+denylist |
| prodlogbot | 无 | 无（safe_write ✓） | 无 bash |
| riskbot | 无 | ✅ 唯一带 role.dbx 防线 | 无 bash |

## 维度 2：硬编码清单

| # | 位置 | 内容 | 处置 |
|---|---|---|---|
| H1 | roles.json:181 pi.cwd | `/Users/lixb/workspace/team-pi-agent` | 参数化 |
| H2 | elastic-prod/test-mcp.ts | 默认值 `/Users/lixb/Downloads/elastic_mcp/…` | env 化+缺失报错 |
| H3 | tencent-docs-mcp.ts:200 | `_shared/scripts/gen_case_xlsx.py` 绝对路径 | 由扩展路径推导 |
| H4 | src/yunxiao-team.ts:25-26 | orgId/spaceId 默认值与 workspace.json 双源 | workspace 权威化，缺配置报错 |
| H5 | reviewer prompt | JAVA_HOME jdk-1.8 路径 | 配置化 |
| H6 | web mcp.tsx:34 | placeholder 公司域名 | 中性化 |
| H7 | prodlogbot/riskbot prompt | ES 索引名与扩展重复 | 收口一处 |
| **H8** | **runtime workspace.json** | **wecomChannels 明文 secret、apiTest sn/userId** | **迁 env（安全项）** |
| H9 | worktree.ts `_lixb` 后缀 | 团队规范 | 豁免保留+注释；riskbot prompt 去重复定义 |
| H10 | mem0_server.py | glm-4-flash 默认 | env 可覆盖，保留 |
| H11 | `.ekko-tmp/` 607 目录 64MB、roles.json.bak×4 | 残留 | 清理+gitignore |

## 维度 3：MCP consumer 矩阵

要点（全表见体检 transcript）：hlk-be-parent 全量启用；pdp-parent 仅 4 个；**hlk-touch/mop-be-parent/monitor 零启用**；`yunxiao_create_comment` 存在无人用；dbx-http 退役未删。

## 维度 4：修复清单

### A. 零风险，可直接做
1. mem0_search：12 处死声明删除 **或** 建会话时注入 MEM0_SEARCH_CONFIG（memCfgFor 现成）——二选一
2. developer prompt 删 codegraph_impact/callers 强制条款（改 codegraph_explore）
3. developer 删 submit_review 声明+prompt 同步（防 ask 弹卡死等）
4. common-develop 删 codegraph×4
5. analyst zread_* → zai_call/zai_list_tools（或连接器注入 PREFIX=zread）
6. bootstrap←runtime 同步（logbot/dbx-native/global-mcp），sync-bootstrap.sh 核零差异
7. 清 .ekko-tmp/ + roles.json.bak*；.ekko-tmp 入 .gitignore
8. H1/H2/H3 绝对路径参数化；H6 placeholder 中性化

### B. 需命令采样后定（bash allowlist）
- 取证：safe_bash 加审计埋点（角色+命令+放行/拒）→ 采集 1-2 周 → 按 role 分组定名单
- 预置候选（未经流量证实）：reviewer=`mvn *`/`git diff*`/`git log*`/`export JAVA_HOME=*`/`ls/cat/grep/find`/`explain*`；**ops=声明 testlog_* 后直接撤 bash（根治）**；developer/common-develop 维持 denylist

### C. 需要决策
1. nacos publish_config 暴露：a) analyst 移除 nacos_call b) generic-mcp 加写闸门 c) server 拆只读 profile
2. dbx 防线推广：developer/common-develop 补 role.dbx；pi 豁免（维护者职责）需写明
3. reviewer bash：allowlist（B 取证后）vs 改专用工具；readOnly 标志语义修正（改名或补拦截矩阵）
4. orgId/spaceId 双源：定 workspace 权威，代码默认删除
