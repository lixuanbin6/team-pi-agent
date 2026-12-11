# 团队化部署计划（PLAN-TEAM-DEPLOY）

> 状态：**阶段 A（A1-A4）已落地**（2026-12-09 六计划批次执行：A1-A3 9cacec2 / A4 e089e22 / 前端 8ad700e）；**阶段 B 部署上线未实施**，等 §6 待拍板（部署位置、首批名单与 token 签发）——见 `docs/BATCH-EXEC-2026-12-10.md` 批次 5。
> 决策已定：集中部署方向（内网服务器 + WebUI 远程访问）；**LLM API key 按用户自己配置**；**部署上线放最后，前置改造先在本地开发调试**。
> 定位：与 PLAN-FE-BE-WORKFLOW 并列的下一个大项；鉴权/身份/工单认领是两者的共同地基。

## 1. 目标与非目标

**目标**：多人通过浏览器使用同一套工单流水线——身份可靠、key 各管各的、工单可认领、操作可追溯；部署上线作为最后阶段。
**非目标**：不做细粒度权限矩阵（小团队先只做身份+审计）；不做执行面分布式 agent（等硬约束出现再演进）；不做公网 HTTPS 方案细节（待部署位置拍板）。

## 2. 已拍板决策

| 决策 | 内容 |
|---|---|
| 部署形态 | 集中部署（不每人本地下载——协作资产必须单一真源） |
| LLM API key | **按用户自己配置**（各人各账号，费用归属清晰） |
| 账号形态 | **一人一访问令牌**（服务端签发，身份由服务端从 token 解出，不信任客户端自报）——key 挂可靠身份上，自报名字不可接受 |
| 节奏 | 前置改造本地开发调试 → 服务器部署上线放最后 |

## 3. 设计要点

### 3.1 鉴权（一人一 token）
- 服务端持有 `{用户名, token}` 条目表（配置文件手工维护，V1 无注册流程）
- WebUI 登录页输入用户名+token → 存 localStorage → 所有请求带 `Authorization`；服务端中间件解出 operator 注入请求上下文
- 未带/错 token → 401；供应商 key 接口只允许读写本人的
- V2（后续）：企微 OAuth 扫码登录，token 自动签发（企微渠道已集成，顺路）

### 3.2 身份渗透
- 分支命名 `_{lixb}` 硬编码 → `_{operator}`（worktree.ts）
- 人工闸确认（confirmed/deployed）记录确认人 → 工单事件流 + 审计日志
- 云效对接：写操作记录 operator（云效侧任务可见经办人）
- 审计日志：operator/动作/对象/时间，落 WF_ROOT/audit.log（append-only）

### 3.3 per-user auth（key 按用户配置）
- **模型目录与凭据分离**：models.json（目录/档位）团队共享一份；auth 按用户隔离（`auth-{operator}.json` 或 auth store 多用户条目）
- `ModelRuntime.create({authPath})` 按会话的 operator 解析 authPath（会话创建时从请求上下文取 operator）
- WebUI 供应商页个人化：登录后只读写本人 key；展示脱敏（sk-***尾4位）；保存即写入本人 auth
- key 缺失：会话创建明确报错引导「你还没配置 API key → 供应商页」
- usage 聚合到 operator 维度（成本各人可见）

### 3.4 并发隔离与工单认领
- workspace 进程级单选（current-workspace）→ **按会话携带 workspace**（推广 C3 的按会话 Map 模式；注意排查 current-workspace 读取点全集）
- 工单 owner：票加 owner 字段，认领（claim）/转让；看板按人筛选；非 owner 推进写票时提示（不硬禁，团队小互信为先）
- AGENT_MAX_CONCURRENT 按团队规模调（默认 4 → 建议 6-8）

### 3.5 部署阶段（最后执行）
- 服务器环境：Bun + JDK8/maven + node/pnpm + git 部署 key + MCP stdio 依赖（dbx/elastic/nacos/yunxiao 配置迁移）
- 进程：launchd/nohup → systemd unit（`com.team-pi-agent.kernel` 迁移）；日志轮转（logrotate）
- 备份：WF_ROOT（state.json/artifacts/knowledge/记忆）+ auth 文件每日快照
- 网络开启：`TEAM_PI_BIND=0.0.0.0` + 上述 token 鉴权必须先行验收；HTTPS 反代（待部署位置拍板：内网裸跑可免）

## 4. 分期与验收

### 阶段 A：本地开发调试（部署前置改造，全部本地可调）
| # | 任务 | 验收 |
|---|---|---|
| A1 | token 鉴权中间件 + 登录页 | 无 token 401；带 token 全功能可用；身份解出正确 |
| A2 | 身份渗透（分支后缀/闸门确认人/审计日志） | 分支名带 operator；确认记录入事件流；audit.log 可查 |
| A3 | per-user auth + 供应商页个人化 | 两人各自配 key 互不可见；key 缺失报错引导；usage 按人聚合 |
| A4 | workspace 按会话隔离 + 工单 owner 认领 | 两会话不同 workspace 互不串；票认领/转让/筛选可用 |
| A5 | 全量回归 | verify.sh 全绿；既有单流程（建票→开发→审查→测试→部署）双人并发实测 |

### 阶段 B：部署上线（最后）
| # | 任务 | 验收 |
|---|---|---|
| B1 | 服务器环境准备 + systemd 迁移 | 服务器常驻、开机自启、日志轮转 |
| B2 | 配置/数据迁移（WF_ROOT、repos、auth、mcp.json） | 迁移清单逐项核对；备份/恢复演练一次 |
| B3 | 网络开启 + 团队验收 | 两人远程同时使用一周无串台；备份可恢复 |

## 5. 风险

- **workspace 单选假设渗透面**：current-workspace 的读取点需全量排查（最大隐藏工作量，A4 前先盘点）
- **per-user auth 与 pi 引擎耦合**：ModelRuntime authPath 按会话传——已确认 1.8 签名支持，但 auth 文件格式/热更新行为需实测
- **多人并发写同一票**：owner 认领是软约束，v1 接受互信前提下的误触，事件流可追溯
- **key 安全**：auth 文件权限 600；接口脱敏；不上 git

## 6. 待拍板

- [ ] 部署位置：公司内网开发机（推荐起步，免 HTTPS）vs 公网云服务器（需 HTTPS 反代 + 更强防護）
- [ ] 团队首批用户名单与 token 签发方式
- [x] 与 PLAN-FE-BE-WORKFLOW 的实施顺序（建议：FE-BE P1 → 本计划阶段 A → FE-BE P2/P3 → 本计划阶段 B；鉴权/owner 是 FE-BE 多人认领的地基）——已被「六计划同批合并」架空：阶段 A 与 FE-BE P1–P3 已于 2026-12-09 同批落地
