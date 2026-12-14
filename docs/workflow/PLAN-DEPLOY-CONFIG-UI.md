# PLAN: 发布配置 UI 化（Deploy-Config-UI）

> 状态：**规划完成，待 owner 批准后实施** ｜ 日期：2026-12-14 ｜ 来源：owner 需求「发布编排启用后，Jenkins 地址/token/项目→job 对应关系要在 UI 里自助配置，不依赖改文件」
> 背景：G-1 部署编排已上线（deploy.json 规范包配置 + DeployAdapter），但配置只能手改文件；owner 希望 UI 自助配置并支持「测试连接」「拉取 job 清单」。
> 关联：[ARCHITECTURE-2026-12-13.md](../product/ARCHITECTURE-2026-12-13.md) §3 接缝清单 #1（部署接缝）· G-R1 弹窗体系 · G-T1 审计视角

---

## 0. 现状与已核实依据

| 事实 | 出处 | 影响 |
|---|---|---|
| deploy.json schema（adapter/environments/targets/options/poll）+ mtime 缓存已就绪 | src/core/deploy/config.ts | 写能力在此文件上扩展，schema 不变 |
| 凭据解析顺序：环境变量（JENKINS_URL/USER/TOKEN，可经 options 改名）← 凭据文件（缺省 `~/.config/jenkins-dev.conf`，与 jenkins-publish skill 共用，KEY=VALUE）| src/core/deploy/jenkins.ts L14-20 | UI 配置 token 的落点 = 凭据文件（600 权限），deploy.json 仍零凭据值 |
| GET /deploy/config 现返回 enabled/adapter/registered/environments | src/routes/deploy.ts | 改造为脱敏全量配置 |
| hash 冲突检测先例（PUT /knowledge/index）| src/routes/admin.ts | 配置保存可带版本防覆盖（v1 简化：单人先不做，见 §7 风险） |
| 脱敏先例 maskChannelForClient（无明文/尾4位）| src/wecom-secret.ts | **属企微域不可 import**（底稿教训，见 §7）——deploy 域内置通用 mask 函数 |
| 原子写先例 atomicWrite（tmp+rename）| src/mcp-config.ts | deploy.json 与凭据文件写盘均复用 |
| 连接器面板先例（连接测试/脱敏回显/表单校验）| web/src/features/mcp.tsx | UI 面板照此模式 |
| 弹窗三原语 + 原生弹窗禁用闸门 | web/src/ui.tsx + scripts/check-native-dialogs.sh | UI 全走 uiConfirm/uiPrompt/uiPick |
| 已知 Jenkins 事实：实例 jenkins-dev.meiguanjia.net；env 参数 `prestg-hlk`=测试环境、`prestg2-hlk`=测试环境2；git-parameter 的 branch 需 `origin/` 前缀 | ~/.pi/agent/skills/jenkins-publish/SKILL.md | environments 初值与校验规则的依据 |

**已有实现底稿**：`git stash`（`PLAN-DEPLOY-CONFIG-UI 底稿`）——后端半成品 +542 行（PUT/测试连接/jobs 代理方向正确），但 **typecheck 不过** 且 deploy 域误 import 企微脱敏模块（接缝违规）。实施时 `git stash pop` 参考，**以本文档为准重审**，尤其脱敏须内置通用函数。

---

## 1. 目标与用户交互（owner 需求原文对齐）

> 「我告诉你 Jenkins 地址（或者其他地址）和 token 和项目对应关系，通过 UI 配置发布」

- 设置中心新增**「发布配置」**分区：Jenkins 地址、user、token（脱敏回显）、环境列表、项目→job 映射，全部在 UI 编辑保存
- **测试连接**按钮：填完立刻知道地址/凭据对不对（含可达性与认证结果、耗时）
- **拉取 job 列表**按钮：从 Jenkins 拉真实 job 清单供 targets 下拉选择（job 名不用手猜；也允许手输覆盖）
- 保存即生效（mtime 缓存自动重读，无需重启 kernel）

---

## 2. API 设计（routes/deploy.ts 扩展）

| 方法+路径 | 入参 | 出参 | 错误码 |
|---|---|---|---|
| **PUT /deploy/config** | 完整配置 `{adapter, environments:[{id,label,params?}], targets:{project→{target,params?}}, options:{url, credFile?, envParam?}, poll?}` + 可选 `token?: string`、`user?: string` | 脱敏后配置（同 GET 形状） | 400 校验失败（adapter 未注册/environments id 空/target 空/both missing）；500 写盘失败 |
| **POST /deploy/test-connection** | —（用当前已保存配置；body 可带临时覆盖 url/token 供「保存前测试」） | `{ok, httpStatus?, latencyMs, jobCount?, error?}` | 超时/网络错误 → ok:false 带人话 error |
| **GET /deploy/jobs** | —（用当前配置凭据） | `{ok, jobs:[string], error?}` | 401/超时/配置缺失 → ok:false 人话 |
| **GET /deploy/config**（改造） | — | 脱敏全量：`{enabled, adapter, registered, environments, targets, options:{url, credFile}, credentials:{hasToken, userMasked}, poll}` —— **token 值零返回** | — |

### 保存语义（PUT）
1. 校验：adapter ∈ 注册表；environments 每条 id 非空且唯一；targets 每项 target 非空
2. 写 deploy.json（tmp+rename 原子写；**不含 token**）
3. 若 body 带 token/user：合并写入凭据文件（缺省 `~/.config/jenkins-dev.conf`，可被 options.credFile 覆盖）——只更新 JENKINS_URL/JENKINS_USER/JENKINS_TOKEN 三键，**保留文件里其他键**；文件不存在则创建 + chmod 600
4. 审计 `deploy-config.save`（**记录动作与脱敏摘要，绝不记录 token**）
5. mtime 变化 → 下次 loadDeployConfig 自动重读（既有机制），无需重启

### 脱敏规则（deploy 域内置，不 import 企微模块）
- token：永不返回；只回 `credentials.hasToken`
- user：返回尾 4 位（`***abcd`）
- 测试连接与 jobs 代理的错误信息：只透传「可达性/认证失败/超时」分类与 Jenkins 状态码，**不透传任何含凭据的原始响应**

---

## 3. WebUI 设计（设置中心新分区「发布配置」，nav 放 agents 之后）

| 控件 | 行为 |
|---|---|
| Jenkins 地址 | input，保存进 options.url |
| user | input，已配置时占位符「已配置（***abcd）」，留空 = 不更新 |
| token | password input，同样脱敏占位；留空 = 不更新 |
| 「测试连接」 | POST test-connection，展示 ok/状态码/耗时/错误人话（含「地址不可达」「认证失败」「超时」三分类） |
| 「拉取 job 列表」 | GET /deploy/jobs → 结果存本地状态供 targets 的 job 下拉；失败展示 error |
| environments 动态行 | id + label，增删行；id 重复前端拦截 |
| targets 动态行 | project 名 + job（下拉 = 拉取的清单，可手输）+ branch 参数（默认 `origin/main`，title 注明 git-parameter 需前缀） |
| 「保存」 | PUT 全量；成功 Toast + 重拉脱敏配置；失败展示 400 原因 |
| 说明条 | 凭据文件位置（脱敏显示）+ 「token 只写不读」+ 生效无需重启 |

零原生弹窗（闸门已就位）；样式沿用 agents.css/mcp.css 私有模式。

---

## 4. 测试清单

### 阶段 1（bun test）
- PUT 校验矩阵：合法保存 / adapter 未注册 400 / environments 空 400 / targets 空 target 400
- token 写入：凭据文件创建且 600 / 合并保留其他键 / 二次保存不重复写 / **审计与响应零 token**
- GET 脱敏：hasToken 正确 / user 尾4位 / 全响应无 token 值
- test-connection：mock fetch 成功（jobCount）/ 401（ok:false 人话）/ 超时 / 网络错误
- jobs 代理：成功清单 / 401 / 配置缺失
### 阶段 2（vitest + happy-dom，照 mcp.test.tsx 模式）
- 面板渲染（脱敏占位）/ 测试连接按钮状态流 / job 下拉（拉取成功与失败）/ environments/targets 增删行与校验 / 保存成功与 400 展示

---

## 5. 分阶段实施与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| 1. 后端 API | PUT 脱敏改造/测试连接/jobs 代理 + 凭据文件合并写（600）+ 测试 | `bun x tsc --noEmit` + `bun test` 全绿（**含「全响应零 token」断言**） |
| 2. WebUI | nav + features/deploy.tsx/.css + SettingsCenter 接线 + vitest | `verify.sh --web` 全绿 + 浏览器全链路：填地址 token → 测试连接 → 拉 job → 配 targets → 保存 → 看板 deployed 弹窗出现环境选择 |

依赖：阶段 2 依赖 1。两阶段各自独立提交。

---

## 6. 与既有底稿的关系

`git stash`（`PLAN-DEPLOY-CONFIG-UI 底稿`）保存了中断代理的后端半成品（+542 行）。方向正确（PUT/测试连接/jobs 代理），实施时 pop 参考；**两处必须重审**：①typecheck 错误（相对路径）②deploy 域 import wecom-secret 的接缝违规——脱敏改为 deploy 域内置通用函数。

---

## 7. 风险清单

| # | 风险 | 防护 |
|---|---|---|
| 1 | token 泄露面（日志/审计/响应/快照） | 写路径零 token；GET 零 token；审计脱敏；测试含「全响应零 token」断言 |
| 2 | 凭据文件权限 | 创建即 chmod 600；git 外路径；不进 bootstrap |
| 3 | 并发写 deploy.json | 单人场景 + tmp+rename 原子写；v1 不做版本锁（风险 #4 观察） |
| 4 | 多端同时编辑互相覆盖 | v1 接受（单人）；出现真实冲突时升级 hash 版本锁（先例：PUT /knowledge/index） |
| 5 | Jenkins 不可达时的报错质量 | 错误三分类人话（不可达/认证失败/超时）+ 状态码透传 |
| 6 | 接缝纪律 | 脱敏函数 deploy 域内置；禁止 import 企微/云效模块（底稿教训写入实现注意） |
| 7 | 测试连接被滥用为探针 | 仅读 API 无副作用；审计留痕；无速率限制（单人） |
