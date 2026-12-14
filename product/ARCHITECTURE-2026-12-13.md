# 架构与流程能力总档 — 2026-12-12/13 批次执行

> 本文档 = owner 指令「按批次实现并验证，整体做完把整个架构流程能力落成文档」的交付物。
> 覆盖 5 个提交（`c9833c7` → `85536b9`），44 文件，+3449/-462 行，24 个新文件。
> 全程工程闸门：`verify.sh --web` 全绿（typecheck + 852 单测 + 五套集成 + 118 路由快照 + 134 前端测试 + bootstrap 对账）。
> 配套文档：[PRODUCT-PLAN-2026-12-12.md](PRODUCT-PLAN-2026-12-12.md)（Why/What）· [ROADMAP-2026-12-12.md](ROADMAP-2026-12-12.md)（When）

---

## 1. 产品与架构总览

**产品**：工单状态机驱动的团队智能体平台——AI 干活，人拍板。kernel（Bun+TS 零框架 HTTP+SSE，src/）是产品，WebUI（React19+zustand+原生 CSS，web/src/）与企微/curl 是同权入口，Electron 是最薄壳。

**四层分离**（复用的骨架，产品原则 7「引擎与规范分离」）：

```
┌─ kernel 引擎（通用，零团队专名）─────────────────────────┐
│ 状态机+闸门 │ 角色会话 │ dispatch 路由 │ deploy 编排 │    │
│ 能力注册表读取 │ 审计 │ 调度 │ WAL/看门狗/断点续跑 │       │
└──────────────┬───────────────────────────────────────┘
┌─ 规范包 pi-workflows（团队定制 = 数据，MR 评审）──────────┴────────┐
│ workflow.json（7 阶段 × light/risk/frontend/bug 档位）            │
│ roles.json（13 角色卡 = 授权真源）│ capabilities.json（能力元数据）│
│ deploy.json（发布目标映射）│ prompts/ skills/ extensions/         │
└──────────────┬────────────────────────────────────────────────┘
┌─ 适配器（可换件）─────────────────────────────────────────────┐
│ DeployAdapter（Jenkins 首实现）│ ChannelAdapter（企微）│ 需求源（云效）│
└──────────────────────────────────────────────────────────────┘
┌─ 三方（团队选择）────────────────────────────────────────────┐
│ Jenkins │ 企微 │ 云效 │ 腾讯文档 │ dbx │ nacos │ ES │ mem0 │ GLM │
└──────────────────────────────────────────────────────────────┘
```

---

## 2. 本轮新增能力（按批次）

### 批次 A — 清场核实与小修（`c9833c7`）

| 项 | 交付 |
|---|---|
| 批次 6 核实 | 记忆重要性评分 / 治理钩子 4.9 / 插件目录 4.10 / 项目级 workflow 覆盖 **已由工程会话完成**，Now 前两项划掉 |
| 北极星基线脚本 | `scripts/north-star.ts`（`--json` 可供看板/周报管道）——基线实测：**2026-W38 走通 7 张，此后近两月无新增 deployed，在途 developing=19**（部署摩擦的量化证据）；口径：事件史每票计首次 `→ deployed`，排除全局/企微会话 |
| bootstrap 对账入闸门 | verify.sh 新增 `bootstrap sync check`（本地跑，CI 无运行时目录自动跳过；漂移 > 0 闸门红） |
| 专名出清审计 | `product/audits/2026-12-12-专名出清审计.md`——A 类（需出清）仅 1 处：contract.ts `hlk-` 前缀硬编码（已在批次 D 出清）；`wecom:` key 协议随 ChannelAdapter 重构（Later） |
| 存量票迁移演练 | 真实数据 dry-run **无可补组**——关闭 |

### 批次 B — G-2 缺陷修复快车道（`2822c78`）

工单类型新增 `kind: "bug"`（复用档位机制，不新造状态子机）：

| 阶段 | bug 档语义 |
|---|---|
| developing | 跳过方案分析直达修复：读云效缺陷单 → 根因定位（文件 Class#method:line 证据先行）→ 最小改动（禁止顺手重构）→ 自检真实命令输出 → 「✅ 修复摘要」四行 |
| done | 审查机器闸保留：**遮症状不修根因记 P0**；验证证据必须真实输出；回归风险评估（需补测未补记 P1） |
| cased | 回归验证点交付（复现条件 / 修复前现象不再出现 / 修复后预期 / 波及面防回归抽测），腾讯文档正规交付 |
| testing | 缺陷回归：复现还原 → 前后对照 → 探针轮照常 |

改动面：workflow.ts 分流 + tickets 类型 + kernel/routes 校验 + Board 建票选项 + `bug-flow`/`ticket-kind-api` 测试。**cfg.bug 缺失回落主配置**（向后兼容）。

### 批次 C — G-1 部署编排 v1（`16c5230`，+1709 行）

**发布动作从状态机外的人肉 Jenkins 收进 kernel 编排**：

```
deployed 闸门弹窗（人工选环境）→ confirm:true
  → kernel 经 DeployAdapter 触发发布（事件 type=deploy 落工单事件史）
  → 异步轮询回读状态直到终态/超时
  → 终态事件（deploy-done: success|failure|unknown）+ SSE 推看板徽章
```

- **`src/core/deploy/adapter.ts`**：DeployAdapter 接口（`deploy/status`）+ 注册表——**接口零平台专名**，发布后端不定死
- **`jenkins.ts`**：首个适配实现（凭据走环境变量，mock fetch 单测）
- **`config.ts`**：`deploy.json` 规范包层配置（adapter 启用 / environments 弹窗选项 / project→target 映射，mtime 缓存；**未配置 = 零副作用走现状**）
- **`flow.ts`**：非阻塞编排（inflight 去重 / 超时报 unknown 如实不谎报 / 发布失败不影响已 deployed 状态）
- **语义红线**：自动化的是「执行」不是「决策」——触发只有 advance(confirm:true) 一个人口；state 只影响徽标不动 stage
- 新增只读 API `GET /deploy/config`、`GET /deploy/:ticketId`；看板环境选择 + 发布徽章 SSE 实时

### 批次 D — G-T1 三方能力注册表（`b6108df`）

- **`capabilities.json`**（规范包层，与 workflow/roles 同目录）：能力元数据声明——`boundary: read|write|side-effect` + `seam` 接缝归属 + `guard` 护栏说明；顶层 `projectAliases` 声明契约消费端短名
- **`GET /capabilities`** 能力矩阵：元数据 ∪ roles.json 授权反查 join；**未注册但被引用的能力标 `registered:false`**——常态化审计视角
- **UI**：顶栏 ⚗ 能力矩阵弹窗（能力/边界/接缝/授权角色/护栏，未登记置灰标注）
- **A 类专名出清**：contract.ts 去除 `hlk-` 前缀硬编码——消费端别名改由 `projectAliases` 数据声明；生产链路（契约注入/一致性闸门/nearestContractEndpoint）经 `aliasesFor()` 自动接规范包数据；**引擎从此零团队专名**
- 教训入库：所有依赖契约过滤的集成 fixture 需带 capabilities.json（exec-stage 首个暴露，已修）

### 批次 E — G-R1 对话智能路由 v1（`85536b9`）

独立对话里专业的事自动路由给专业角色（`DISPATCH_ENABLED` 灰度，**默认关**）：

```
独立对话发消息 → dispatch.classify（一次轻量 LLM，15s 超时，不开会话不跑工具）
  ├─ answer    → 路由到只读角色直答（安全边界在代码：白名单取 roles.json readOnly=true，
  │              模型点名写角色 → 整体拒绝）
  ├─ to-ticket → 不直答：弹窗展示分类理由 → 人填工单号 → 走既有 /pin+/prompt 进流水线
  └─ ask       → 弹窗角色单选（LLM 失败/超时/非法输出/不确定 全部降级到这——最坏表现只是多一个弹窗）
```

- runRole 核心**零改动**：路由只决定 roleName，角色边界（工具白名单×cwd×readOnly + safe_bash 进程拦截）原生生效
- 忙时不路由（流式/队列有货按既有队列语义）；工单对话、企微/定时频道零影响
- 审计新增 `action=dispatch`；测试 33 例（分类器解析/降级/白名单拒绝/接线/前端三态）

---

## 3. 适配器接缝清单（G-S1 结构层交付，团队 B 换实现照此清单）

| # | 接缝 | 接口位置 | 现有实现 | 团队 B 换实现要做的 |
|---|---|---|---|---|
| 1 | **部署** | `src/core/deploy/adapter.ts` DeployAdapter | JenkinsAdapter（jenkins.ts） | 新写 xxx.ts 模块末尾自注册 + deploy.json 换 adapter 名 |
| 2 | **IM 渠道** | `src/channels/`（ChannelAdapter 语义） | WecomAdapter（企微专名穿透为已知债，重构在 Later） | 实现 WSClient 形态适配器（参考 mock-adapter） |
| 3 | **需求源** | `src/yunxiao-team.ts` + `src/core/yunxiao-sync.ts` + `src/routes/yunxiao.ts` | 云效（建父子任务/缺陷拉取/状态同步） | 同接口另写适配器（Jira 等） |
| 4 | **Case 交付** | roles.json tools 声明 `tencent_docs_create` + cased 档 prompt | 腾讯文档 | 换工具白名单 + prompt 中交付指令（规范包层改动） |
| 5 | **文档/PRD 读取** | roles.json tools `prd_fetch` / `tencent_docs` | 腾讯文档 | 同上，规范包层改动 |
| 6 | **模型/供应商** | `src/core/provider-store.ts` + AGENT_DIR 配置 | GLM 系（多模型已拍板按角色分档） | 供应商管理面自助配置，零代码 |

> 接缝纪律：新代码零团队专名（原则 7）；接缝清单的审计由 GET /capabilities 矩阵常态化承载。

---

## 4. 验证体系（本轮状态）

| 闸门 | 内容 | 状态 |
|---|---|---|
| typecheck | tsc --noEmit（src+web） | ✅ |
| 单测 | bun test：**852 pass / 8 skip / 0 fail**（91 文件，3332 断言）——本轮净增 ~113 例 | ✅ |
| 集成 ×5 | exec-stage（审查闸门/契约流转/部署提醒）· watchdog · unattended（企微/排重）· guard-chain · ext-bind | ✅ |
| 路由快照 | snapshot-routes --check（115→**118** 路由 / 9 导出，防导出面漂移） | ✅ |
| 前端 | vitest 134 测试 + vite 构建隔离 outDir | ✅ |
| bootstrap 对账 | 双拷贝漂移检查（**本轮新入闸门**，CI 自动跳过） | ✅ |

**已知运行注意**：① deploy.json/workflow.json/bug 档生效需重启 kernel（owner 择机）② G-R1 需 `DISPATCH_ENABLED=1` 显式开启 ③ verify 整跑勿与并行会话的闸门同时执行（.ekko-tmp 竞争，曾致 16 分钟假性超时两次）④ verify.sh 输出勿接 `| tail` 管道后台跑（缓冲吞日志）。

---

## 5. 度量与基线

- **北极星**（周走通 picked→deployed 工单数）：基线 **2026-W38 = 7 张**；W39–W50 无新增，在途 19 张堆积——`bun scripts/north-star.ts`（--json 供管道）
- 支撑指标：中断恢复事件 4 次 / 阶段流转 88 次（断点续跑运转痕迹）；部署环节人肉动作 ~3 次/单 → **G-1 上线后 1 次/单**（只握弹窗确认）
- 后续待建：一次通过率 / 缺陷逃逸率 / FAIL 弹回率聚合（G-Q1，数据面已由 bug 档与 testing 台账就绪）

---

## 6. 待 owner 输入 / 实战验证的项（本轮未自动化部分）

| 项 | 依赖 |
|---|---|
| G-F1 前端实战首战（第二阶段退出战） | 真实前后端需求选择（中等规模/契约面清晰/双端均衡）；前端开发者介入 = 第二人实测 |
| G-M1 泛化（服务间契约） | G-F1 契约锚实战验证后 |
| G-S1 starter-kit 校准 | 团队 B 技术栈/工具链信息 |
| 批次 6 内核重启 | deploy.json / bug 档 / dispatch 生效需重启 kernel（owner 择机） |
| 存量票迁移 `--apply` | dry-run 无可补组，无需执行 |
| G1-B bash allowlist | 审计采样至 12-16/12-23 到期拍板 |
| v12 UI dir-2 落地 | 方向已拍板（dir-2 Linear），分屏滚动，未在本轮范围 |

---

## 7. 团队 B 复用指南（三步接入）

1. **fork 规范包**：以 pi-workflows-bootstrap 为起点——改 workflow.json 阶段/档位（团队交付流程）、roles.json 角色卡（技术栈/工具白名单/模型）、capabilities.json（能力元数据 + projectAliases）、deploy.json（发布目标）
2. **写适配器**：按 §3 接缝清单，有真实接缝需求的先写（DeployAdapter / 需求源 / IM），Case 交付与文档只改规范包
3. **零引擎改动**：kernel 不需要为团队 B 编译或修改——所有差异都在第 1、2 步的数据与可换件里
