# PLAN: agent 工作区产品化管理（Agents-WS）

> 状态：✅ 三阶段已实施（2026-12-14：阶段 1 API `dc85cff` / 阶段 2 WebUI `de8f8c4` / 阶段 3 备份 `8e463d6`；verify --web 全绿，单测 895+前端 139，快照 128 路由；生效需重启 kernel）｜ 日期：2026-12-11 ｜ 来源：工作流优化分析（三层调查）第 8 项「双真源/手工运维区」问题
> 背景：运行时 `~/.pi/workspaces/pi-workflows/agents/<ws>/`（现有实例 ops-agent）完全靠手工 mkdir+写文件维护，无 API/UI/备份。方案：产品化 CRUD + 文件管理 + 独立快照备份。

## 0. 方案依据（已核实的代码事实）

| 事实 | 出处 | 影响 |
|---|---|---|
| 路由表是精确键 Record，动态参数需 kernel fetch 层加正则 | src/kernel.ts L116 起 | 新路由一律用 query params 传参（同 GET /knowledge/file），避免改 kernel fetch |
| 新增路由必须重生成 routes.snapshot.json，--check 是 verify 闸门 | scripts/snapshot-routes.ts | 每阶段收尾跑 `bun scripts/snapshot-routes.ts`（无 --check） |
| `safeInsideBase(base, p)` = 词法前缀 + realpath 双防线，已导出 | src/routes/meta.ts L240 | 文件 API 防穿越直接复用 |
| contentHash + 409 冲突检测已在 PUT /knowledge/index 落地 | src/routes/admin.ts | 文件编辑保存复用同款 |
| 会话 key=`${ticketId}:${role}`；`disposeSessionsOfRoles(roles,{skipStreaming})` | src/core/agent.ts L52/171/176 | 删除前查 isStreaming，忙时 409 |
| DELETE /skills 已有「移入回收目录而非硬删」模式 | src/routes/admin.ts、src/core/skills.ts L85 | 删除 agent 工作区沿用：rename 到回收目录 |
| atomicWrite（tmp+rename） | src/mcp-config.ts | 写 workspace.json 复用 |
| bootstrap 三件套是 JSON 配置单源；sync 守卫只对 JSON 有定义；方向写反曾两次丢数据 | scripts/sync-bootstrap.sh 头注释 | 备份选独立快照，不扩 sync-bootstrap |
| 测试隔离：preload 把 PI_WORKFLOWS_ROOT 指临时目录 | scripts/test-preload.ts | 新测试照抄 |
| GET /agents 已存在（并发仪表快照） | routes.snapshot.json | 新路由用 /agents/workspaces、/agents/files 前缀 |
| listWorkspaces() 对 agents/ 无条件收录（哪怕无 workspace.json） | src/core/workspace.ts L16 | 列表 API 需自标 hasConfig |
| 设置中心 = SETTINGS_SECTIONS + section 分发 | web/src/nav.ts、web/src/components/SettingsCenter.tsx | 新分区三处落点 |

## 1. API 端点设计（新域文件 src/routes/agents-ws.ts，共 10 条）

### 1.1 工作区 CRUD

| 方法+路径 | 入参 | 出参 | 错误码 |
|---|---|---|---|
| GET /agents/workspaces | — | `{current, list:[{name, hasConfig, description?, mcpCount, skillsCount, scriptsCount, promptsCount, totalBytes, mtime}]}` | — |
| POST /agents/workspaces/create | `{name, description?, skills?: string[]}` | `{ok, name, dir, created}` | 400 名非法/技能不存在；409 已存在或与 projects 同名 |
| DELETE /agents/workspaces | `{name, confirm: true, force?}` | `{ok, trash}` | 400 缺 confirm/不存在；409 当前工作区有流式会话且未 force |

- name 正则复用 /projects/create：`/^[a-zA-Z0-9][\w.-]*$/`；创建前查 `projects/<name>` 同名 409（workspaceConfigFile() 先查 projects 后查 agents，重名歧义）。
- 创建**不自动切换**当前工作区（UI 提供「切换过去」按钮走既有 POST /workspaces/select）。
- 可选 skills 参数：名字须在 `_shared/skills` 或该 agent 的 skills/ 下真实存在，逐个 symlink，任一不存在整单 400（all-or-nothing）。

### 1.2 文件管理（dir 白名单 `["scripts","prompts"]`）

| 方法+路径 | 入参 | 出参 | 错误码 |
|---|---|---|---|
| GET /agents/files | `?ws=&dir=` | `{ws, dir, files:[{name, size, mtimeMs, binary}]}`（平铺一层） | 400 dir 越白名单/ws 不存在 |
| GET /agents/files/read | `?ws=&dir=&path=` | `{path, content, hash, total, truncated}` | 400 穿越/非文本/超限；404 |
| PUT /agents/files | `{ws, dir, path, content, hash?}` | `{ok, hash, created}` | 400 穿越/超限/非文本；409 hash 冲突（带 currentHash/current/diff） |
| DELETE /agents/files | `{ws, dir, path, confirm: true}` | `{ok, trash}` | 400 穿越/缺 confirm；404 |

限制常量：读上限 256KB（截断 + truncated:true）；写上限 512KB；文本扩展白名单 `.md .txt .json .yaml .yml .sh .ts .js .py .toml`；读时前 8KB 含 NUL 判 binary 拒读。

### 1.3 备份（阶段 3）

| 方法+路径 | 入参 | 出参 | 错误码 |
|---|---|---|---|
| POST /agents/workspaces/backup | `{name}` | `{ok, backup, files, bytes}` | 404 |
| GET /agents/workspaces/backups | `?name=` | `{list:[{dir, ts, files, bytes}]}`（新→旧） | — |
| POST /agents/workspaces/restore | `{name, backup, confirm: true}` | `{ok, restored, preRestoreSnapshot}` | 409 当前工作区须先切走 / backup 越界 |

## 2. 实现要点

### 模块划分
- **src/core/agents-ws.ts**（纯逻辑）：`agentWsRoot(name)`、`agentWsExists(name)`、`overviewOf(name)`（skills 只数含 SKILL.md 的子目录）、`isTextFile(name, head)`、`agentTrashRoot()`（`PI_AGENTS_TRASH_DIR` 惰性 env 覆盖，照抄 skillsTrashRoot() 理由）、`snapshotAgentWs(name, dest?)`（阶段 3 接真）。
- **src/routes/agents-ws.ts**（薄路由层）：

```ts
export interface AgentsWsDeps {
  currentWorkspace: () => string;
  setCurrentWorkspace: (name: string) => void;
  reloadSessions: () => number;
  streamingSessions: () => string[];
}
```

- **src/kernel.ts** 装配：

```ts
...agentsWsRoutes({
  currentWorkspace: () => getCurrentWorkspace(),
  setCurrentWorkspace,
  reloadSessions: agent.reloadSessions,
  streamingSessions: () => [...agent.sessions.entries()]
    .filter(([, s]) => s.agent.state.isStreaming).map(([k]) => k),
}),
```

### 逐端点要点
- **create**：name 正则 → projects/agents 双重 409 → mkdir scripts/prompts/skills → workspace.json 原子写（tmp+rename）`{name, kind:"agent", mcp:[], skills:{disabled:[]}, memory:{enabled:false,scope:""}}` → 可选 skills symlink → `auditHere("agents-ws.create", name)`。
- **delete**：confirm!==true→400 → 当前工作区+streaming 非空+未 force→409（带 busy key 清单）→ **先 snapshotAgentWs（不可跳过）** → rename 进 `agentTrashRoot()/<stamp>-<name>`（重名加序号，EXDEV 用 cpSync+rmSync 兜底）→ 若是当前工作区：切到剩余第一个 + WS_CURRENT_FILE 落盘 + reloadSessions()（逐行对齐 /projects/delete）→ `auditHere("agents-ws.delete", name)`。拒绝删 agents 根与 `.` 开头名。
- **文件四端点**统一三步前置：dir 白名单 → ws 存在性 → `safeInsideBase(join(WF_ROOT,"agents",ws,dir), path)`。读：先 stat 大小再读 + NUL 嗅探。写：hash 冲突检测复刻 PUT /knowledge/index（无 hash 视为新建语义，目标已存在且未带 hash→400）；目录不存在 mkdirSync recursive。删除：单文件 rename 进回收目录。全部写路径 auditHere。
- **restore**：当前工作区→409 先切走；覆盖前**强制**对运行时现状做 preRestore 快照（无 force 旁路）。
- **快照更新**：收尾跑 `bun scripts/snapshot-routes.ts`（无 --check）重生成基线。

## 3. WebUI 页面

| 文件 | 改动 |
|---|---|
| web/src/nav.ts | SettingsSection 加 `"agents"`；SETTINGS_SECTIONS 加 `{id:"agents", label:"智能体工作区"}`（放 mcp 之后） |
| web/src/features/agents.tsx（新） | 面板主体 |
| web/src/features/agents.css（新） | 沿用 mcp.css 私有样式模式 |
| web/src/panels.tsx + SettingsCenter.tsx | re-export + 分支一行 |

AgentsWsPanel 结构：
- notice 条（目录位置 + 删除=快照+回收目录说明）
- 列表区（.row-card 对齐 SkillsPanel）：名称 + [当前] pill + 概览 pills（scripts/prompts/skills 计数 + 大小）+ [文件][备份][删除]
- 创建 Modal：name 正则预校验、description、初始技能多选（GET /skills source ∈ shared/user）
- 删除流：uiConfirm(danger) → 409 时 Modal 列流式会话 + 输入工作区名逐字确认 → force
- FileBrowserModal（Modal lock）：scripts|prompts tab、文件列表（binary 置灰）、textarea 编辑（记 hash → 409 冲突展示 current/diff + 重新加载）、新建（扩展名前端预校验）、删除 uiConfirm
- 数据通道走 web/src/api.ts 的 api<T>()（自动 Bearer）

## 4. 备份方案：独立快照（不扩 sync-bootstrap）

理由：
1. agents/ 内容是运行时本地产物（ticket_watch.log、.DS_Store、可执行 pi-ops），进 git 仓库不合适；
2. sync-bootstrap 守卫只对 JSON 有定义，agents/ 塞进去只能降级为无守卫逐文件 cp——正是两次事故的高危形态；
3. 快照单向 append-only，结构上不可能写反；
4. 与删除/restore 的「先快照再动手」天然复用同一函数。

防丢失守卫三道：restore 前双重快照（无条件，无 force 旁路）；删除前强制快照；保留策略 `~/.pi/backups/agents/<yyyyMMdd-HHmmss>-<name>/` 每工作区 20 份 + 每日定时自动快照（复刻 startPluginUpdateWatch 模式，指纹未变跳过）。

## 5. 测试清单

### 阶段 1（bun test，对齐 skills-delete.test.ts 模式）
- src/routes/agents-ws.test.ts：create 正则/同名 409/成功结构/symlink all-or-nothing；delete 缺 confirm/409 流式/force 后 trash 含 workspace.json/切换+WS_CURRENT_FILE 落盘；audit 断言；PI_AGENTS_TRASH_DIR 隔离。
- src/routes/agents-files.test.ts：list/read；`../` 穿越 400；symlink 逃逸 400；二进制拒读；>512KB 拒写；hash 冲突 409；新建返回 hash；单文件进回收目录；dir 越白名单 400；ws 不存在 400。

### 阶段 2（vitest，对齐 mcp.test.tsx）
- web/src/features/agents.test.tsx：列表渲染、非法名拦截、删除确认流、409 冲突重载入口、扩展名预校验。

### 阶段 3
- src/agents-backup.test.ts：快照结构、排除 .DS_Store/*.log、20 份裁剪、preRestore 快照、restore 当前工作区 409、指纹跳过。

### 既有文件
- scripts/routes.snapshot.json 重生成（非手编）。sync-bootstrap 不动。

## 6. 分阶段实施

| 阶段 | 内容 | 验收 |
|---|---|---|
| 1. API | core/agents-ws.ts + routes/agents-ws.ts（7 条）+ kernel 装配 + 2 个 test + 快照重生成 | `bash scripts/verify.sh` 全绿；对 ops-agent 只读验证 GET 列表正确 |
| 2. WebUI | nav.ts + features/agents.tsx/.css + panels/SettingsCenter 接线 + test | `bash scripts/verify.sh --web` 全绿；浏览器全链路实测；`#/agents` 深链直达 |
| 3. 备份 | core/agents-backup.ts + 3 条路由 + 每日定时器 + test + 快照重生成 | verify.sh 全绿；对 ops-agent 手工 backup 一次确认结构且原目录不变 |

依赖：阶段 2 依赖 1；阶段 3 独立于 2（可并行）。

## 7. 风险清单

| # | 风险 | 防护 |
|---|---|---|
| 1 | 路径穿越 | safeInsideBase 双防线 + dir 白名单 + name 正则；测试显式覆盖 ../ 与 symlink 逃逸 |
| 2 | 删除误操作 | confirm + 前端逐字输入工作区名；快照+回收目录（非硬删）；audit |
| 3 | 同步/恢复方向 | 单向 append-only；restore 前强制 preRestore 快照；不引入双向 sync |
| 4 | 会话失效时机 | 默认 409（streaming 非空）；force 后 reloadSessions 全量重建 + 切走；rename 保证旧 fd 在 trash 路径继续有效 |
| 5 | workspace.json 半截 | tmp+rename 原子写 |
| 6 | 写穿生产 | 测试 preload 隔离；trash/backup root 惰性 env 覆盖 |
| 7 | 大文件/二进制 | statSync 先查大小；NUL 嗅探；列表置灰 |
| 8 | projects/agents 同名歧义 | create 前 409 |
| 9 | 快照漂移 | 每阶段最后一步固定重生成快照；verify --check 硬闸 |
| 10 | GET /agents 语义混淆 | 路由键分层 /agents/workspaces、/agents/files |
