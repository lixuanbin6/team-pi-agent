# 统一决策（云效按清单执行）部署说明 — 阶段三

> 适用：`docs/superpowers/plans/2026-12-15-user-decisions-phase3.md` 交付物（批准清单 → 逐项串行执行）。
> 规格：`docs/superpowers/specs/2026-12-14-user-decisions-design.md`（阶段三 = 云效范围验证和旧入口退出）。

## 1. 单操作者前提（硬性）

决策写入服务**每工作区仅限一个 kernel 实例、一个真实操作者**。多 operator 共享同一 kernel 前**不得启用决策写入**：批准名单、账号映射、决策锁均按单操作者假设设计，共享实例会出现 A 批准、B 名单、锁互斥误伤等越权/死锁面。扩多操作者属阶段四跨端任务，启用前先停写。

写闸（decision-gate）启动即领取 `<DECISION_DIR>/lock` 并全程持有；第二个写入者 `initDecisionGate` 失败（held/multi-host），决策写 API 一律 503——看到 503 先排查是否双实例，不要重试硬闯。

## 2. 构建与重启

```bash
bun run build:web          # 主目录禁跑 dist 产物变更之外的构建（部署时统一执行）
launchctl kickstart -k gui/$UID/team-pi-kernel   # 重启 kernel（按本机服务名）
```

重启等价刷新：决策模块无模块级内存状态（唯一豁免 = 写闸的 `{workspace, token}` 运行时身份），全部即读即写盘。

## 3. 批准名单（allowlist）配置

**默认空 = 禁止批准**（批准一律 403），配置后才可签发授权。

- **admin API**（推荐，沿用 admin 鉴权，写入即审计一条 `decision.allowlist`）：
  - `GET /admin/decision-allowlist` → `{ workspace, accountIds }`（当前工作区名单）
  - `POST /admin/decision-allowlist`，body `{ "accountIds": ["da-xxxxx"] }`（**账号稳定编号，非姓名**；姓名→编号映射见 `<DECISION_DIR>/accounts.json`，approve 路由内 `assignAccountId` 幂等映射）
- **直接编辑文件**：`<DECISION_DIR>/allowlist/<workspace>.json`，内容为编号字符串数组（workspace 名经 `encodeURIComponent` 作文件名）：
  ```json
  ["da-mgx3ab2c-9f1e2a3b"]
  ```
  缺文件/空文件/半截 JSON = 空名单（fail-closed）。删除账号时名单自动联动清理（防被删编号残留签发）。

## 4. 旧入口状态：已物理作废，旧草稿不继承

- 旧 10 分钟写窗口（`YUNXIAO_TOKEN_UNTIL`）、旧草稿（`YUNXIAO_WRITE_DRAFT`）全仓**零读写点**（`src/core/yunxiao-exit.integration.test.ts` ⑥ fs 扫描钉死）；旧 `POST /yunxiao/confirm|discard`、`GET /yunxiao/state|draft` 路由已删除（分派回落 404）；扩展写工具三件套已物理删除，只读 `yunxiao-mcp.ts` 保留。
- **旧草稿仅作可核对的参考，不继承任何权限**：旧窗口作废后遗留的草稿内容不会转为决策记录、不会获得批准、不会被执行；执行唯一入口 = `POST /decisions/:id/approve`（显式动作，三闸核验）。
- 字句/回答永不签发授权：`/ask` 答「确认创建」「暂不确认创建」均只落盘答案（集成借权矩阵⑨钉死）。

#### 4.5 工具防循环护栏（阶段三增补，kernel 内置）

同一会话内同一工具+相同参数连续 3 次失败/被拒 → 第 3 次起挂起并弹卡让用户决策：允许重试一次 / 本会话放行 / 放弃；挂起超时（默认 10 分钟）返回停止，批准卡保持待答——事后批准仍写入授权缓存，agent 重发同一调用即可继续。阈值与超时可用 env 调整：`TEAM_PI_TOOL_LOOP_LIMIT`（默认 3）、`TEAM_PI_TOOL_AUTH_TIMEOUT_MS`（默认 600000）。对内置/扩展/自定义工具全部生效（tool_call 统一拦截层）；熔断写审计（action tool.loop.block）并发 SSE `tool-loop-blocked` 事件。

## 5.0 批次创建入口（主路径）：agent 提案工具

agent 起草云效工单清单后，应调用 `propose_yunxiao_batch` 工具生成批准卡（自动创建冻结清单的决策记录并弹卡）——这是批次创建的主路径，替代手工 curl。工具失败（写闸未就绪等）会以错误返回，agent 将降级为文本说明并引导走 POST /decisions。角色纪律已写入 roles.json（developer/pi/common-develop/fe-developer）：云效批次一律走提案工具，禁止文本确认。

## 5. 执行语义

- **批次创建入口**：`POST /decisions`（body `{by, summary?, origin?, deadlineAt?, items:[{kind,title,payload}]}`；kind 限 `yunxiao.create|yunxiao.update`，payload 透传冻结；origin 缺省 `{task:"batch",session:"api",step:"create"}`、deadlineAt 缺省 now+48h；仅 admin/本地自动化/受控前端调用，agent 不新增会话侧写通道）。
- **批准即执行**：`POST /decisions/:id/approve` 成功后异步触发执行器（不阻塞 HTTP 响应）；批准窗 30 分钟（`expiresAt = now + 30*60_000`），完成即失效（批准清单全终态 → grant-consumed）。
- **待确认期限**：记录 deadlineAt（缺省创建后 48h）过期后批准 → **410「待确认已过期，需新请求」**（与答案提交 410 同一边界语义：恰好到期仍有效，晚于才过期；深层闸在 approveItems 内 fail-closed）。
- **四原则**：先持久领取（claimed）再发起；逐项串行；已成功跳过（终态即使授权未消费也跳过）；失败停在该项。
- **歧义不猜**：MCP 超时/进程崩溃 = 结果未知 → 该项标 **verify** 并停止批次（转人工核实，绝不自动重发、绝不按同名猜测）；云效明确拒绝（isError）= failed 停批；成功 → done + `externalRef`（工单 id/serialNumber）。
- **单飞**：同批次第二个 run 遇 claimed 项即停（余项进 remaining）；路由侧在跑/无剩余 → 409。
- **改方案** = 关闭旧请求（`POST /decisions/:id/cancel`）+ 以新 `planVersion` 经 `POST /decisions` 重建差异清单。旧批准盘上保留（审计可见）但不再放行任何动作；新记录不继承批准，须重新显式批准（借权矩阵⑧）。
- **重启恢复**（终审修复后语义）：重启后运行 `scanUnfinished` 扫描未完成记录，只标记、绝不自动重发；`planVersion` 不符 → manual（人工接手），不自动恢复执行。

### 5.1 崩溃残留（claimed 残留）人工接手

进程在领取落盘后、结果落盘前崩溃 → item 停在 claimed：run 恒 409、执行器恒 busy。扫描遇「有 approval 且存在 claimed item」的记录 → `resumeFlag` 置 **manual**（转人工），重启后连机恢复不再缺席。人工接手步骤：

1. 读盘 `<DECISION_DIR>/records/dc-<n>.json`，确认 claimed item 与其发起内容（payload 冻结在盘上）；
2. **先查远端**（云效按标题/字段核对是否已写入，绝不按同名猜测）：

| 远端核实结果 | 盘上处置 |
|---|---|
| 已写入 | item 改 `done` + 补真实 `externalRef`（工单 id/serialNumber） |
| 未写入 | item 改 `verify`（保持待核实语义），随后按需显式重批（见 5.2）→ 重置 pending 重跑 |
| 无法唯一对应 | 保持 `claimed`/`manual` 不动，人工线下闭环；绝不猜、绝不自动重发 |

3. 处置后该批次随批准窗/扫描语义恢复正常流转；每步人工操作记录证据（谁、何时、核实结论）。

### 5.2 verify/failed 恢复闭环（显式重批重置）

verify/failed 是终态：执行器终态 skip、`/run` 409「不可原地重试」——**恢复唯一路径 = 显式重批**：`POST /decisions/:id/approve` 带 `itemIds` 指明该 verify/failed 项 → 批准同时将该项重置 `pending`（人工显式动作，规格「确认未写入后重新批准」的落地；30 分钟批准窗重新起算）→ 批准即执行器重跑（或再经 `/run`）。隐式重批（itemIds 缺省=全部 pending）天然不含终态项，绝不触碰 verify/failed——绝不自动重发。done/skipped 即使显式点名也不重置（同一条目绝不二次发起）。

## 6. 审计位置

- kernel 审计：`<WF_ROOT>/audit.log`（JSONL，逐行一条）。批次逐项审计 action=`yunxiao.batch.item`（operator=批准账号编号，成功/失败均记）；名单变更 action=`decision.allowlist`。
- 决策记录本体：`<DECISION_DIR>/records/dc-<n>.json`（answers/approval/items 状态与 externalRef 一并留痕）。
- 路径缺省：`WF_ROOT = ~/.pi/workspaces/pi-workflows`，`DECISION_DIR = <WF_ROOT>/decisions`（env `PI_WORKFLOWS_ROOT` / `TEAM_PI_DECISION_DIR` 可重指）。

## 7. 云效连接配置与已知兜底（重要声明）

- 空间配置生效路径（修复循环第 1 轮·重要#1 修正，勿按旧文「三字段全走 env > workspace.json」理解）：
  - **orgId / spaceId**：env `YUNXIAO_SPACE_CONFIG` > `projects/<workspace>/workspace.json` 的 `yunxiao` 段（`resolveYunxiaoConfig` 每次直读该文件，活路径）> 团队默认。
  - **taskTypeId / defaultAssignee / defaultCustomFields：当前唯一生效途径 = 进程 env `YUNXIAO_SPACE_CONFIG`**（JSON：`{"orgId":"…","spaceId":"…","taskTypeId":"…","defaultAssignee":"…","defaultCustomFields":{…}}`）——执行器 `loadSpaceConfig` 对这三个字段只读 env；写进 workspace.json **静默不生效**（历史 workspace.json→env 同步分支要求已物理退场的 yunxiao-write 连接器才触发，新部署不会再走）。
  - **workspace.json 正式化悬空（债，与上并案登记）**：让三字段真正回落 workspace.json 需改 `loadSpaceConfig`/同步链，属后续正式化任务；在完成前，部署必须经 env 配齐三字段，否则创建工单落到 shim 兕底值（见下）。
- **shim 兜底仍在生效**：`assignedTo` 兜底链（payload > 空间 defaultAssignee > `YUNXIAO_DEFAULT_ASSIGNEE` > shim 值 `68ec74a419f260d93e7bbe2f`）与 `customFieldValues` shim（任务类型 `e9fba0c0…` / 优先级 `0153d2b9…`）自扩展移植，**尚未由 workspace.json 正式化**——部署时若空间配置不全，创建的工单会落到 shim 指定的负责人/字段值。**上线前务必在 env 配齐 defaultAssignee 与 defaultCustomFields**，消除 shim 依赖（正式化债见上方并案条目）。
- **`TEAM_PI_MCP_CALL_TIMEOUT_MS` 生产不得设置**：它只是测试收窄钩子（默认调用超时 120s、initialize 90s）；生产误设短值会把正常慢调用误判为超时 → verify 停批转人工，制造无谓的人工核实量。
- 父子挂接键是 `parentId`（`parentWorkItemId` 会被 MCP schema 剥离导致挂接失败——扩展实测教训，payload 组装已按此实现）。

## 8. 冒烟清单（测试项目先行）

1. allowlist 配置 → `GET /admin/decision-allowlist` 往返确认；
2. agent 起草清单 → `POST /decisions` 建批次（body `{by, summary?, origin?, deadlineAt?, items:[{kind,title,payload}]}`；kind 限 `yunxiao.create|yunxiao.update`，payload 透传冻结；by 经 assignAccountId 幂等映射为账号编号）→ 201 `{id}`；
3. AskCard「批准清单」→ `POST /decisions/:id/approve` → 观察逐项执行与工单号（externalRef）回填；
4. 取消路径：`POST /decisions/:id/cancel` → 批准 423、执行停；过期路径：deadlineAt 已过的记录批准 → 410「待确认已过期，需新请求」；
5. verify 路径演练：断网/超时注入 → verify 停批 → 人工核实：未写入 → 显式重批（approve 带 itemIds 指明 verify 项）→ 重置 pending 自动重跑；已写入 → 改 done+externalRef；崩溃残留演练：杀进程后重启 → 扫描标 manual → 按 §5.1 三态处置；
6. 借权矩阵复验锚点：`bun test src/core/yunxiao-exit.integration.test.ts`（另一任务/改方案/否定句/旧入口四格 + 旧入口死透六条）。

## 9. 回归三关（交付门槛）

```bash
bun run test          # kernel 侧全绿
bun x tsc --noEmit    # 类型关
bun run test:web      # 前端全绿
```
