# PLAN-TEAM-PLATFORM — 团队平台化改造（用户/凭据/流程可配置）

> 2026-12-22 立项。目标：中心=账本+调度+凭据+公网工具；客户端=跟人走的执行器；一切凭据 UI 配置；流程不写死；换终端不卡流程。
> 所有决策已 owner 拍板（2026-12-21/22 对话），本文是唯一执行依据。

## 已拍板决策

| # | 决策 | 结论 |
|---|---|---|
| 1 | 登录 | v1 用户名+密码+邀请码；v2 企微扫码（挂起，等管理员权限） |
| 2 | 凭据权限 | 团队凭据仅 admin 可改；成员只读 + 可填「我的凭据」 |
| 3 | 模型 key | 成员 key 客户端本地自配（中心不碰）；团队 key admin 配（无人值守+兜底） |
| 4 | 内网凭据（db/ES） | 保险箱 user scope，加密下发本人客户端 |
| 5 | 流程编排 UI | v1 表单式（不做拖拽画布） |
| 6 | agent 循环 | D-5 下放客户端；中心保留轻量循环（团队 key）跑无人值守 |
| 7 | 登录名 | owner = `lixb`（迁移后首 admin） |
| 8 | 老 token | 保留可用（legacy_tokens 兼容，零中断） |

## 事实基础（2026-12-22 代码调查结论）

- 硬编码：云效 5 值集中 `src/yunxiao-team.ts:25-30` + 散落重复 8 处（yunxiao-exec.ts:83/85/99、tickets.ts:229、agent.ts:926/928、web 4 处、yunxiao-mcp.ts:120）；GitLab host 2 处（gitlab.ts:16、propose-gitlab-merge.ts:35）。
- 凭据读取：全部在 kernel 进程（cloud 工具）；入口 `src/load-env.ts:12-14`（WF_ROOT/.env 注入 process.env）。
- UI 设置页注册链路 5 点：nav.ts:10/12-24 → SettingsCenter.tsx:27-40 → ui.ts:9-12（深链）→ CmdK.tsx:31 → nav.test.tsx 锚点。
- auth 测试保护清单：auth.test.ts（6 组）+ operator-auth.test.ts + runner/dispatcher 豁免面 + LoginPage.test.tsx——重构必须保持全绿。
- Stage 影响面：类型+NEXT/PREV 集中 workflow.ts:6/94-101；但 deployed/done 语义锚散布 10+ 文件（deploy/flow、retro、memory-gc、contract、projects-registry）→ **阶段完全自由编排不现实，v1 锚点保留**。
- 安全遗留：docs/SKILL.md 里有明文 token（SERVER-OPS-GUIDE.md:39）与 nacos 账密（hlk-service-run/SKILL.md:53）——D-2 顺手清理。

## 批次总览

| 批次 | 主题 | 工作量 | 依赖 | 状态 |
|---|---|---|---|---|
| D-1 | 用户层（SQLite）+ 邀请码登录 | 1 天 | 无 | 🔨 进行中（user-store.ts 骨架+测试 6/6 绿） |
| D-2 | 凭据保险箱 + 团队设置 UI + 硬编码出清 | 2 天 | D-1 | 待开工 |
| D-3 | 流程可配置（锚点保留切面） | 2 天 | D-1 | 待开工 |
| D-4 | Pi Desk 客户端收敛 | 1 天 | D-1 | 待开工 |
| D-5 | agent 循环下放（任务包协议） | 3 天 | D-1~D-4 | 待开工 |
| D-6 | 企微扫码 | 0.5 天 | D-2 | 挂起（等企微管理员） |

总计约 9 天有效工作量。**每批：实现→测试全绿→本机端到端→部署云端→owner 验收，通过才进下一批。**

---

## D-1 用户层（进行中）

**目标**：operators.json（一串 token）→ 真实用户模型（SQLite）。登录=用户名+密码；邀请码准入；老 token 兼容。

### 已完成
- `src/core/user-store.ts`：users/sessions/invites/legacy_tokens 四表（bun:sqlite WAL）；scrypt 密码；token 只存 sha256；operators.json 自动迁移（首用户=admin）+ 归档；`resolveToken` 会话→legacy 兜底链。
- `src/core/auth.ts` 接入：resolveOperator/verifyLogin 先走用户层，operators.json 原路兜底（兼容期双轨）。
- `src/core/user-store.test.ts`：6 测试全绿（迁移兼容/密码/会话/邀请码/角色禁用/用户名规则）。

### 待做
| # | 任务 | 验收 |
|---|---|---|
| D1-1 | auth 路由扩展：`POST /auth/login`（用户名+密码→发会话 token）、`POST /auth/register`（邀请码+用户名+密码）、`POST /auth/bootstrap`（首管理员）、`GET /auth/me`（当前用户信息） | curl 全链路 |
| D1-2 | 管理路由（admin only）：`GET/POST /admin/users`（列表/建用户）、`POST /admin/invites`（发邀请码）、`POST /admin/users/:name/role|disable` | admin token 可操作、member 403 |
| D1-3 | authMode 语义更新：off/bootstrap（无任何用户）/on（有用户）三态保持；bootstrap 态允许调 /auth/bootstrap | 现有 auth.test 全绿 |
| D1-4 | 登录页 UI 改版：用户名+密码表单（替代贴 token）+ 邀请码注册入口 | LoginPage.test 调整后全绿 |
| D1-5 | 迁移实测：云服务器 operators.json（lixb）→ 登录 lixb → 老 token 并行可用 | owner 验收 |

### 明确不做（D-1 范围外）
- 密码找回（无邮件通道；admin 重置）
- 权限细分到工具级（角色三档足够）

---

## D-2 凭据保险箱 + 团队设置 UI

**目标**：所有三方凭据/团队配置收进中心 SQLite（加密），UI 配置，代码零硬编码。

### 表结构
```sql
CREATE TABLE secrets (
  scope TEXT NOT NULL,          -- team | user | project
  owner_id TEXT,                -- user scope 时的属主；team 为 NULL
  project TEXT,                 -- project scope 时的项目名
  kind TEXT NOT NULL,           -- yunxiao|gitlab|jenkins|tencent_docs|wecom|glm_team|elastic|dbx|nacos
  key TEXT NOT NULL,            -- 如 orgId/spaceId/token/host/webhook
  value_enc TEXT NOT NULL,      -- AES-256-GCM（主密钥=env TEAM_PI_MASTER_KEY，首次启动自动生成落 WF_ROOT/.master-key 600）
  updated_by TEXT, updated_at TEXT,
  PRIMARY KEY (scope, kind, key, owner_id, project)
);
```

### 任务
| # | 任务 | 说明 |
|---|---|---|
| D2-1 | `src/core/secret-store.ts`：get/set/delete/list（值脱敏）+ AES-GCM 加解密 + 主密钥管理 | 单测覆盖加解密回环/错误主密钥 |
| D2-2 | 解析层重构（兼容期双轨：secrets 优先 → env 兜底）：<br>· yunxiao：yunxiao-team.ts 团队配置（orgId/spaceId/状态映射/经办人/工单前缀）迁 DB；resolveYunxiaoConfig 改读<br>· gitlab：gitlab.ts+propose-gitlab-merge.ts 的 GITLAB_HOST/TOKEN<br>· jenkins：jenkins.ts resolveCreds 加 secrets 优先<br>· tencent-docs/wecom webhook/团队 GLM key：extensions 读取点接入（extensions 在 jiti 独立实例——经 globalThis 桥暴露 secretStore 读取函数，同 operator store 模式） | 现有功能回归：云效搜索/MR/发布/文档全链路照常 |
| D2-3 | 硬编码出清：yunxiao-exec.ts:83/85/99 shim 改读配置；agent.ts:926 YX_FLOW 迁配置；HLKCRM 前缀正则统一走 ticketIdPattern（tickets.ts:229/agent.ts:928/web 4 处——web 从 /capabilities 接口取） | `grep -rE "68b533ed|f9464a01|68ec74a4|e9fba0c0" src/ pi-workflows-bootstrap/` 零命中（test/doc 除外） |
| D2-4 | 团队设置 UI：SettingsCenter 新增「团队凭据」分区（注册 5 点）；分卡片：云效/GitLab/Jenkins/腾讯文档/企微/团队模型 key；值脱敏回显+写入；admin 可写 member 只读（403） | owner UI 配一遍云效 → 工单云效同步照常 |
| D2-5 | 安全清理：SERVER-OPS-GUIDE.md 明文 token、hlk-service-run SKILL.md nacos 账密——改占位符+提示去保险箱配 | grep 无明文 |
| D2-6 | 「我的凭据」（member scope）：UI 页 + ES/dbx/nacos 类凭据入保险箱 user scope；runner 执行时解密下发（下发给本人在线客户端，内存即用即弃） | 成员 UI 配 ES 凭据 → prodlog 查询走 runner 成功 |

### 验收（owner）
UI 填云效 token/orgId → 提交一张带云效号的工单 → 状态回写成功；删掉 .env 里旧值 → 全流程不中断。

---

## D-3 流程可配置（锚点保留切面）

**影响面结论**（调查证实）：deployed/done 是系统能力锚点（发布编排/复盘/GC/契约闸/工作区管理 10+ 文件绑定）。**v1 不做完全自由编排**——锚点阶段保留，中间阶段可增删排序。

### 设计
- 系统锚点阶段（id 固定，系统能力绑定）：`picked`（入口/云效配对）、`done`（审查通过/契约闸/终态判定）、`deployed`（发布/GC/复盘）、`confirmed`（人工确认闸，可选保留）。
- 中间阶段：id 自定义（如 `design`、`self-test`），每个阶段可配 role/auto/gate（human/review-pass/test-pass/无）/工具覆盖。
- NEXT/PREV 从 DB 流程定义生成（workflow.ts:94-101 改读配置，代码正则表退役为缺省模板）。
- 现有 5 变体（标准/bug/风险/轻量/前端）迁成 5 条流程定义模板，工单创建时选流程（kind/scale 现有字段映射为模板选择，保持兼容）。

### 任务
| # | 任务 | 验收 |
|---|---|---|
| D3-1 | workflows 表 + workflow.ts 改造：`loadWorkflowFor(project)` 改读 DB 流程定义；NEXT/PREV 动态生成 | 现有 workflow 相关测试全绿（缺省模板等价现状） |
| D3-2 | 锚点守卫：流程定义校验器（必须含 picked/done/deployed 锚点；gate/role 引用存在性） | 非法定义 400 |
| D3-3 | 5 模板迁移脚本（等价现状语义） | 迁移后现工单流转不变 |
| D3-4 | UI 编排器（表单式）：流程列表 + 阶段增删/排序/选角色/选闸门 + 模板另存 | owner UI 新建「紧急修复」3 阶段流程，工单按它走完 |
| D3-5 | stage 语义分支收敛：agent.ts 的 stage 相关 if 链改由流程定义驱动（锚点 id 匹配） | YX_FLOW/收尾逻辑走锚点匹配，自定义阶段不破坏 |

### 明确不做（v1）
- 阶段重命名锚点/多终态/条件分支流（依存太多）——远期

---

## D-4 Pi Desk 客户端收敛

| # | 任务 | 验收 |
|---|---|---|
| D4-1 | 登录改造：用户名+密码 / 邀请码注册（替代手填 token；老 token 输入框保留兼容期） | 新装客户端 3 步接入 |
| D4-2 | 「我的模型」页：GLM key 本地存储（Electron safeStorage 加密落 userData），直连智谱验证按钮 | 配 key → 测试连通 → 工单模型调用走个人 key |
| D4-3 | 项目登记整合：主界面内项目列表/登记入口（现已在看板内，客户端加快捷入口） | — |
| D4-4 | 会话续期：客户端启动静默 refresh token（30 天滚动） | 长期使用不再要求重新登录 |

---

## D-5 agent 循环下放（任务包协议）

**目标**：成员日常工单的 agent 循环在客户端跑（个人 key 直连模型），中心退为调度+账本+公网工具代理。

### 任务包协议 v1
```
中心 → 客户端（poll 响应扩展）：
taskPackage: {
  ticketId, stage, role, systemPrompt, contextRefs[], toolAllowlist[],
  mcpEndpoints[]   // 该角色需要的中心侧工具端点（云效/文档等，客户端经中心代理调用）
}
客户端 → 中心：
- 本机工具：本地执行
- 中心侧工具：POST /agent/proxy-call {ticketId, tool, args}（中心用团队凭据执行，结果回）
- 循环产物：事件/产物照现有 /result 通道回传记账
```

### 任务
| # | 任务 | 验收 |
|---|---|---|
| D5-1 | 任务包生成（中心）：工单入 developing → 组包入队（复用 dispatch 通道） | poll 拿到任务包 |
| D5-2 | 客户端 agent 循环：esbuild 打包 kernel 的 runRole 核心（模型直连个人 key）+ 本机工具 + 代理调用 | 客户端跑通一张工单的 developing 全程 |
| D5-3 | 中心代理调用端点（团队凭据执行公网工具）+ 审计 | 云效调用经代理，审计归成员 |
| D5-4 | 中心轻量循环保留：无人值守任务（定时/自动分析）用团队 key | admin 配团队 key → 定时任务跑通 |
| D5-5 | 降级链：个人 key 缺失 → 用团队 key（提示）→ 都无 → 任务挂起待人 | 三态各验一次 |

### 风险
- kernel runRole 依赖深（会话/记忆/闸门）——下放的是「循环」不是全量 kernel；产物回传后闸门判定仍在中心
- 模型流量不经中心 → 中心审计缺模型侧信息（工具调用审计仍在中心，可接受）

---

## 部署纪律（全程有效）

1. 每批完成：bundle → 云端 reset → 重启 → 端到端验证 → owner 验收
2. 双会话纪律：commit 前 branch --show-current
3. 数据迁移一律「先迁后归档」：operators.json / .env / workflow.json 保留回滚路径
4. 鉴权切换灰度：TEAM_PI_AUTH_MODE=legacy|users 双态开关，出问题秒切回

## 时间线

```
D-1（1d）→ D-2（2d）→ [owner 验收点 A：登录+凭据 UI 化完成]
→ D-3（2d）→ [owner 验收点 B：流程可配置]
→ D-4（1d）→ D-5（3d）→ [owner 验收点 C：循环下放]
D-6 企微扫码随时插入（等管理员权限）
```
