# 模块健壮性修复计划（PLAN-MODULE-FIX）

> 状态：**F1/F2 已落地**（2026-12-09 六计划批次执行：F1 bb33703 / F2 a4d1c79+71d6e42）；**F3 增强批未排期**（仅 SKILL.md 解析健壮化、知识库条目预览已顺带落地）——剩余项见 `docs/BATCH-EXEC-2026-12-10.md` 批次 2。
> 来源：`docs/MODULE-AUDIT-2026-12-09.md` 六模块管理面体检的「新立项」优化点（已被 G7/G4/TEAM-DEPLOY/UX 清单覆盖的部分不重复，见体检报告 §7 去重表）。
> 横切背景：六模块共同短板「有读无写/有写无诊」——本计划主攻**崩溃与安全类硬伤**，其次一致性，增强项按需。

## F1 批：崩溃与安全硬伤（快赢，~1 天，全部本地可调）

| # | 模块 | 修复 | 验收 |
|---|---|---|---|
| 1 | 定时任务 | tick 回调 `loadSched()` 加 try/catch（坏 JSON 记日志跳过本轮，不崩内核）；saveSched 改临时文件+rename 原子写 | 坏 schedule.json 下内核存活且日志可见；写中途 kill 无半截文件 |
| 2 | 供应商 | auth.json 写后 `chmod 0600`；`POST /providers/test` 的 JSON.parse 移入 try | 文件权限 600；auth 损坏时测试接口返回 4xx 而非 500 |
| 3 | 知识库 | 穿越检查改 `full === base \|\| full.startsWith(base + sep)` + realpathSync（meta.ts:77,86）；删除死代码 src/core/knowledge.ts（收编 meta.ts 副本） | `../repo-evil` 与 symlink 用例被拒；grep 全仓无 core/knowledge import |
| 4 | MCP | testMcp 加 AbortSignal 超时（10s） | server 无响应时 10s 返回失败态而非永久挂起 |

## F2 批：一致性与可观测（~1-1.5 天）

| # | 模块 | 修复 | 验收 |
|---|---|---|---|
| 1 | 定时任务 | runTask 异常落 `history(ok:false)` + webhook 告警；cron 保存深度校验（`*/0`/NaN/区间）；UI 人话翻译 + once 徽标 + 清双操作列 | 坏任务失败可见有告警；保存非法 cron 被拒；UI 无误导 |
| 2 | 技能 | toggle 收敛影响面：只重建 `role.skills` 含该技能的角色会话（替代全量 dispose） | 切技能不再打断无关工单流式任务 |
| 3 | 技能 | 来源+shadowed 显式化（loadSkillsList 返回 path/shadowed，UI 展示来源标签与被遮蔽提示，对齐 WaPi SkillInfo 模型） | 同名遮蔽可见；UI 有来源标签与 path |
| 4 | 记忆 | 健康探测：GET /memory/config 附 mem0 ping（3s 超时），不健康显示「mem0 不可达」 | server 停止时 UI 如实显示 |
| 5 | 记忆 | UI 接语义搜索（/search 路由 + 前端切换，替换前端子串过滤）；memList 分页（去 500 静默截断） | 语义搜索可用；>500 条可见 |
| 6 | MCP | 原子写 + env 修改→POST /mcp/reload→重测闭环（reload 路由已存在，UI 加入口） | env 修复无需重启 kernel |

## F3 批：增强（按需排期）

- 定时任务：nextRunAt 计算与错过补跑（对标 WaPi Bun.cron per-task + reconcileStaleRuns）；ExecutionRecord 落盘
- 供应商：连接测试抽样多模型 + 结果带时间戳持久化；预设目录（厂商→baseUrl/常用模型，对齐 WaPi 预设向导）
- 技能：SKILL.md 解析健壮化（frontmatter/缺字段/CRLF）；列表 mtime 缓存
- 知识库：_index.md UI 编辑入口（textarea 保存+冲突提示）；docs/INDEX.md 规范联动（从 docs/ 扫描导入）；预览链接渲染+截断提示
- 记忆：scope 变更警告；手动添加的抽取进度反馈

## 约束与验收总则

- 全部改动不碰 pi 引擎；行为默认向后兼容（单人/现流程不变）
- 每批验收：`bun run typecheck` + `bun test` 全绿 + `bash scripts/verify.sh --web` 全绿 + 对应模块真机冒烟
- 与其他计划并行性：F1/F2 纯 src+web 配置小改，与 GOVERNANCE 快赢批（G1 角色/描述/G3 分档）可同批实施，无文件冲突
