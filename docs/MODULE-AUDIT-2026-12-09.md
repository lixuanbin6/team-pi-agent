# 功能模块体检报告（第二波）：定时任务 / 供应商 / 技能 / MCP 管理面 / 记忆 / 知识库

> 体检日期：2026-12-09；视角：功能管理面（现状→可靠性→体验→WaPi 对照→优化点）。工具可见性视角见 GOVERNANCE-AUDIT-2026-12-09.md。
> 横切结论：六模块共同短板是**「有读无写 / 有写无诊」**——MCP 有开关无表单、记忆有删除无健康诊断、知识库有浏览无编辑；WaPi 对照下差距集中在 **CRUD 表单化、状态真源化、诊断分步化** 三件事。

## 1. 定时任务（scheduler.ts + channels.ts:132-170 + schedule.tsx）

关键问题：
- **坏 JSON 会崩内核**：tick 回调 `loadSched()` 无 try（channels.ts:166）；saveSched 非原子写——对比 roles.json 有哨兵守卫
- **失败静默**：runTask 异常只 console.error，不写 history、不发 webhook；坏任务每 60s 空转无告警
- **错过不补跑**：60s 轮询+精确分钟匹配，停机跨过分钟点触发永久丢失；无 nextRunAt（对照 WaPi：Bun.cron per-task + reconcileStaleRuns 崩溃恢复 + ExecutionRecord 落盘）
- cron 弱校验（`*/0`→NaN 永不触发、不支持区间）；UI 无翻译、once 任务显示 `* * * * *` 误导、双操作列并存
优化：① tick 加守卫+原子写（防崩溃，最优先）② 失败落 history+webhook 告警 ③ nextRunAt 计算+错过补跑（对标 WaPi）④ UI 人话翻译+once 徽标 ⑤ 清双操作列（UX #18 重合）

## 2. 供应商（models.ts + provider-store.ts + providers.tsx）

亮点自述：删除引用守卫 409（providerUsages 三处校验）与 prune 纯函数化**优于 WaPi**。
关键问题：
- **auth.json 明文落盘无 chmod 0600**（provider-store.ts:36）
- 连接测试只打目录第一个模型（不代表全目录）；结果纯字符串无状态机、刷新即丢（对照 WaPi：预设向导+四态状态机）
- `POST /providers/test` 里 JSON.parse 在 try 外——auth 损坏直接 500
- 无预设向导（WaPi：可搜索预设列表）；prune 仅手动
优化：① chmod 0600（一行）② 测试抽样多模型+结果持久化 ③ 预设目录（厂商→baseUrl/常用模型）④ auth 读取入 try ⑤ 死代码清理（providers.tsx:129）

## 3. 技能（skills.ts 40 行 + skills.tsx）

关键问题：
- **toggle 技能 = 销毁全部会话**（admin.ts:216 → reloadSessions 全量 dispose）——正在流式的任务被 abort，一刀切
- **同名遮蔽静默**：四根目录 Map.set 覆盖无提示，UI 丢弃 path 字段（对照 WaPi：SkillInfo 显式 source + shadowed 标记，遮蔽可见可操作）
- SKILL.md 解析过浅（仅 description 一行正则；frontmatter/缺字段/CRLF 未处理）
- loadSkillsList 每次建会话全量同步 IO（技能多时拖慢建会话）
优化：① toggle 收敛影响面（只重建含该技能的角色的会话）② 来源+shadowed 显式化 ③ UI 补搜索/来源标签/path/详情 ④ 解析健壮化 ⑤ 列表缓存（mtime 失效）

## 4. MCP 管理面（mcp-config.ts 18 行 + mcp.tsx 70 行）

关键问题：
- **增删改只能手编 workspace.json**（mcp-config.ts 无 add/edit/delete；G7 已规划表单化）
- testMcp **无 AbortSignal 超时**——server 无响应按钮永久「测试中…」（agent.ts:803）
- 不列工具清单（一条 tools/list 探测路由即可复用 initialize 通道；WaPi McpToolsModal 已证明价值）
- env 缺失提示不可操作（「手动改 .env 重启 kernel」——POST /mcp/reload 路由已存在但 UI 无入口）
- toggleMcp 读改写无锁无原子写
优化：① 表单 CRUD（G7）② test 加超时+分步诊断（DNS/连接/握手/鉴权归因，对标 WaPi mcp-probe）③ 工具清单展示 ④ env 修改→reload→重测闭环 ⑤ 原子写

## 5. 记忆（memory.ts + memory.tsx + mem0_server.py）

关键问题：
- **健康无探测**：active 只表示「配置齐」，server 挂了 UI 仍显示「已启用」；注入链路静默吞错（agent.ts:437）——记忆可能根本没生效而无人知晓
- UI 搜索是**前端子串过滤**——后端语义检索（POST /search）已实现但未接 UI；memList 上限 500 静默截断
- mem0_server.py 孤儿进程（无 systemd/内核托管）、绑 127.0.0.1 无鉴权——**团队部署（远程 kernel）场景直接连不上**
- scope 改错即「失忆」：换 scope 列表瞬间为空无警告；手动添加依赖 LLM 抽取 ~10s，UI 用 setTimeout(800) 兜底刷新（慢抽取时列表不更新）
优化：① 健康探测（ping 进 config 接口，不健康显示「mem0 不可达」）② UI 接语义搜索 ③ 分页 ④ server 托管+非回环支持（挂 TEAM-DEPLOY）⑤ scope 变更警告

## 6. 知识库（knowledge.ts + knowledge.tsx + meta.ts:66-102）

关键问题：
- **src/core/knowledge.ts 是死代码**：全仓零 import，两个函数在 meta.ts:94-102 原样复制——G1 双拷贝教训重演
- **防穿越检查有真洞**：`startsWith(base)` 无尾分隔符（`../repo-evil` 解析为 `<base>-evil` 也能过）+ 未 resolve symlink（meta.ts:77,86）
- **_index.md 无任何 UI 写入口**：唯一修改路径是「让 agent 改」——索引既是注入源又是 UI 真源，写入口缺失使索引治理无抓手
- 与 docs/INDEX.md 归档规范零联动（knowledge UI 不感知 docs/ 现行/归档结构）
- 预览 50k 截断无提示；_renderMd 不渲染链接（文档互跳断裂）；readdirSync 不递归
优化：① 删死代码收编 ② 修穿越检查（`full === base || full.startsWith(base + sep)`）③ _index.md UI 编辑入口（textarea 保存+冲突提示）④ 从 docs/ 扫描导入联动 ⑤ 截断提示+链接渲染

## 7. 与现有计划的映射（去重）

| 优化点 | 已覆盖于 |
|---|---|
| MCP 表单 CRUD / env 闭环 | GOVERNANCE G7 |
| cron 人话翻译 / 双操作列 | UX 清单 #17/#18 |
| mem0 server 托管+非回环 | TEAM-DEPLOY §3.5 |
| 记忆注入框架/分级 | GOVERNANCE G4 |
| 知识库清理去重 | GOVERNANCE 二批 G5 |
| **本报告新立** | 定时任务崩溃防护与补跑、auth chmod、技能 toggle 收敛与 shadowed、testMcp 超时与诊断、记忆健康探测+语义搜索接 UI、knowledge 穿越修复+写入口、H8 相关 auth 0600 |
