# PLAN: 发布配置 UI 化（Deploy-Config-UI）— v2 通用化设计

> 状态：**v2 设计完成（owner 已确认方向：项目级自治 + 首次发布引导），待批准实施** ｜ 日期：2026-12-14
> v1 → v2：owner 指出「需要做成所有项目都通用的逻辑」——修正两处不彻底：①环境 id 混入 Jenkins 参数值（业务环境与适配器参数值分层）②项目→job 映射堆全局大表（改为项目级自治 + 首次发布引导）
> 来源需求：owner「Jenkins 地址/token/项目对应关系在 UI 配置」+「测试连接」+「拉取 job 清单」
> 关联：[ARCHITECTURE-2026-12-13.md](../product/ARCHITECTURE-2026-12-13.md) §3 接缝 #1 · G-R1 弹窗体系 · G-T1 审计视角

---

## 0. 已核实依据（不变，摘要）

- deploy.json schema + mtime 缓存已就绪（src/core/deploy/config.ts）；凭据解析：环境变量 ← 凭据文件（缺省 `~/.config/jenkins-dev.conf`，与 jenkins-publish skill 共用，KEY=VALUE，chmod 600）
- 脱敏先例 maskChannelForClient（企微域，**不可 import**——deploy 域内置通用 mask）；原子写先例 atomicWrite
- Jenkins 已知事实：env 参数 `prestg-hlk`=测试环境、`prestg2-hlk`=测试环境2；git-parameter 的 branch 需 `origin/` 前缀
- `projects/<ws>/workspace.json` 机制已存在（projects/create 写它；项目级 workflow 覆盖批次 6 已做深合并）——publish 块挂这里，向后兼容（新键）
- 弹窗三原语 + 原生弹窗禁用闸门已就位

---

## 1. 通用模型 v2（三层，各自配一次/每项目三行）

```
deploy.json（全局，UI 配一次）              projects/<ws>/workspace.json（每项目，自动生成或手填）
{                                           {
  "connections": {                            "name": "hlk-be-parent", "kind": "project",
    "jenkins-dev": {                          "publish": {
      "adapter": "jenkins",                     "connection": "jenkins-dev",
      "options": { "url": "https://...",        "target": "hlk-prestg_hlk-service-monitor",
                   "credFile": "~/.config/jenkins-dev.conf" }      "envParams": { "test": "prestg-hlk", "test2": "prestg2-hlk" },
    }                                           "params": { "branch": "origin/main" }
  },                                          }
  "environments": [                         }
    { "id": "test",  "label": "测试环境" },
    { "id": "test2", "label": "测试环境2" },
    { "id": "preprod", "label": "预生产" }
  ]
}
```

**通用性语义**：
- **连接（connections）**：发布后端接入点，可多条（第二团队另一个 Jenkins = 加一条连接，引擎零改动）；凭据只落引用（credFile/env 名），值在凭据文件
- **环境（environments）**：业务语义（test/test2/preprod），全项目共享，UI 配一次
- **发布目标（publish 块）**：属于项目——引用一条连接 + 一个目标（job，语义由适配器解释）+ 业务环境→适配器参数值的翻译表
- **编排层零专名**：advance 触发时编排层按 publish.envParams 把业务环境 id 翻译成适配器参数值再交给适配器；适配器拿到的是纯参数，不知道「业务环境」概念
- **新项目零预配置**：无 publish 块的工单推进到 deployed 时，弹窗进入「首次发布引导」（见 §3），确认后 publish 块自动写进 workspace.json

---

## 2. API 设计

| 方法+路径 | 说明 |
|---|---|
| **GET /deploy/config**（改造） | 返回 `{connections(脱敏: url/credFile/hasToken/userMasked), environments}`——token 零返回 |
| **PUT /deploy/config**（新） | 保存连接与环境：body `{connections, environments, credentials?{connection,user,token}}`；校验（adapter 已注册、environments id 唯一非空、connection 的 options.url 非空）→ 原子写 deploy.json → 若带 credentials：合并写凭据文件（600，只更新对应连接的三键，保留其他键）→ 审计（零 token） |
| **GET /deploy/jobs?connection=jenkins-dev** | 代理拉该连接的 job 清单（tree=jobs[name]，10s 超时），错误三分类人话 |
| **POST /deploy/test-connection** | body 可带 `{connection}` 或临时 `{url,user,token}`（保存前测试）；真实调 Jenkins api/crumbIssuer，返回 `{ok,httpStatus,latencyMs,jobCount?,error?}`；审计零 token |
| **POST /advance**（扩展，向后兼容） | confirm 请求新增可选 `publish` 块（connection/target/envParams/params）——deployed 确认时：无 publish 块且带 publish → 校验（connection 存在、target 非空）→ 原子写 workspace.json 的 publish 块（审计）→ 按 publish 触发发布；已有 publish 块 → 按既有 publish 触发；项目无 publish 且 confirm 不带 publish → 走现状（闸门通过不触发发布） |
| **GET /projects/:ws/publish**（新，可选） | 读项目 publish 块（供看板/设置面展示） |

兼容性：deploy.json 的旧 `targets` 键 v2 **移除**（现有仅 monitor 两 job 的映射随迁移进对应项目 publish 块，见 §6）；`GET /deploy/:ticketId`、`POST /agents/*` 等不受影响。

---

## 3. WebUI 设计

| 位置 | 内容 |
|---|---|
| **设置中心「发布配置」分区**（nav 加 "deploy"，放 agents 之后） | ①连接编辑：adapter 固定 jenkins（v1）+ url + user/token（脱敏回显：占位「已配置（尾4位）」留空不更新）+ credFile 路径 + 「测试连接」按钮 + 连接可多条（v1 单条即可，结构上支持多条）②环境编辑：environments 动态行（id/label，id 重复前端拦截）③「保存」= PUT /deploy/config |
| **deployed 首次发布引导**（Board 确认弹窗扩展） | 工单项目无 publish 块时：弹窗在环境选择处显示「该项目首次发布——选择 job 并记住」：连接（默认唯一一条）+ job 下拉（GET /deploy/jobs 拉取，可手输）+ 环境参数值预填（从 environments 与 Jenkins 已知约定推导，可改）+ 勾选「记住此项目的发布目标」；确认后 advance 带 publish 块一次完成（落盘+触发） |
| **已配置项目的弹窗** | 环境下拉（environments 业务语义），确认即触发；看板徽章照旧 |

---

## 4. 测试清单

### 阶段 1（bun test）
- PUT 校验矩阵（合法 / adapter 未注册 / url 空 / environments id 重复）；token 写凭据文件（创建 600 / 合并保留其他键 / **审计与响应零 token**）
- GET 脱敏（hasToken / userMasked 尾4位 / 零 token 值）
- jobs 代理与 test-connection（mock：成功 / 401 / 超时 / 配置缺失人话）
- advance+publish：无块+带 publish → workspace.json 落盘 + 发布触发（fake adapter）；已有块 → 按既有触发；无块无 publish → 现状不触发；校验失败 400 不落盘
- 兼容：旧 deploy.json（含 targets 键）加载不炸（targets 被忽略并告警一次）

### 阶段 2（vitest）
- 设置面：连接表单（脱敏回显/测试连接状态流/保存）/ 环境增删行
- deployed 弹窗：首次引导流（选 job+记住 → advance 带 publish）/ 已配置流（环境下拉直选）

---

## 5. 分阶段实施与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| 1. 后端 | config v2 schema（connections/environments 校验+保存+脱敏）+ publish 落盘 + advance 扩展 + jobs/test-connection + 测试 | tsc + bun test 全绿（含零 token 断言）+ 兼容旧文件 |
| 2. WebUI | 设置分区 + 弹窗引导 + 测试 | verify.sh --web 全绿 + 浏览器全链路：配连接 → 测试连接 → 拉 job → 首次发布引导 → 二次发布直选环境 |

数据迁移：现 deploy.json（12-13 写的 targets 版）改写为 v2（connections/environments），monitor 两 job 的映射移入对应项目 workspace.json 的 publish 块（或删除待首次引导生成）。

---

## 6. 风险清单

| # | 风险 | 防护 |
|---|---|---|
| 1 | token 泄露面（日志/审计/响应） | 凭据文件 600；PUT/GET/审计零 token；测试含零 token 断言 |
| 2 | workspace.json 并发写（advance 写 publish vs 手工编辑） | 原子写 + 重新 loadState 同款「落盘前重读」纪律；单人场景接受 |
| 3 | 首次引导选错 job | 弹窗展示连接名+环境+job 全信息；写后可在项目 workspace.json 或再次引导中修改 |
| 4 | 旧 targets 键残留混淆 | 加载时告警一次并忽略；文档迁移说明 |
| 5 | publish 校验绕过 | 校验在 kernel（connection 存在/target 非空），前端校验只是体验 |
| 6 | 接缝纪律 | 环境翻译是纯数据（envParams），编排层零专名；禁止 import 企微/云效模块 |

---

## 7. 实施注意（前次底稿教训）

中断代理的底稿在 `git stash`（`PLAN-DEPLOY-CONFIG-UI 底稿`）——PUT/测试连接/jobs 代理的**方向**可参考；**必须重审**：①typecheck 错误（相对路径）②deploy 域误 import wecom-secret（接缝违规——脱敏用 deploy 域内置通用 mask）③本 v2 的 schema 已变（connections/publish），底稿的 targets 版实现不可直接复用。
