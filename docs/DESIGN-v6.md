# team-pi-agent v6：操作流畅度整体重规划

> 触发：用户反馈"通过 webUI 操作的过程不流畅"。基于 3808/3809/3824 三单真实使用复盘 + Wa-PiAgent 对照。
> 结论：**架构不需要重构**（kernel 1316 行，状态机/门控/MCP 全部健康），不流畅全在"信息不回流"和"步骤不自动"两类。7 个缺口，~150 行修复。

## 0. Wa-PiAgent 对照结论

| 维度 | Wa-PiAgent | pi-agent | 差距 |
|---|---|---|---|
| 会话为中心 | ✅ 所有对话平铺可查 | ⚠️ 按工单钉定（更严格） | N7：切项目后旧工单消失 |
| MCP 可视化管理 | ✅ 工具列表+测试 | ✅ 已有 | 无 |
| 记忆/上下文可见 | ⚠️ 弱 | ✅ 产物卡+注入提示 | 无 |
| 操作自动化 | ❌ 全手动 | ⚠️ F1-F3 已自动化 | 补完 F6 即超越 |
| 通知 | ❌ 无 | ❌ 无 | N6 |
| 文件改动可视 | ✅ 内置 diff 视图 | ❌ 只有文字描述 | N5 |

**结论**：pi-agent 的架构（状态机门控）优于 Wa-PiAgent（无生命周期），短板全在**可观测性和自动闭环**。

## 1. 七个缺口与修复

### N1 切换工单后对话页不自动跟随
- 现状：工作流选中工单 → 切对话 tab → 显示的还是上一个工单的会话
- 修：`App.tsx` selected 变化时 Chat 自动 `openConv` 该工单最新会话（一行 effect）

### N2 后台分析完成无提示
- 现状：/pin 自动分析在跑，用户不知道何时完成、完成了什么
- 修：看板卡片 ⟳ 完成后闪一次 ✅（state diff 检测），Chat 页 conversation 列表条目加"新回复"圆点（updatedAt > lastSeen，localStorage 记 lastSeen）

### N3 设计文档位置不可见
- 现状：analyst 写完 docs/v38/...md，用户不知道文件在哪
- 修：看板卡片产物徽章（已有）hover title 显示完整相对路径；对话页产物卡 summary 加路径

### N4 产物卡只显示当前阶段
- 现状：done 阶段看不到 picked 的分析
- 修：Chat 产物卡改为列出**全部** artifacts（ picked/done/cased 折叠分组），当前阶段展开

### N5 文件改动清单不可见
- 现状：developer 改了 23 个文件，UI 只能看到回复文字里的描述
- 修：execStage 完成后 kernel 对 worktree 跑 `git status --short`，结果追加进 artifact.reply 尾部"改动文件清单"段（~10 行）；done 产物卡自动展示

### N6 完成后无通知
- 现状：reviewer 跑完只能刷新看
- 修（最小）：复用 schedule 的企微 webhook——advance 完成后若 WECOM_WEBHOOK 存在则推送一条（stage + verdict），~8 行

### N7 切项目后旧工单消失
- 现状：看板过滤 project===current，切走后看不到旧项目工单，以为丢了
- 修：看板顶部加项目切换下拉（复用 ws-picker 数据），选中项目过滤保留，另加"全部项目"选项显示所有工单（灰显非当前项目的）

## 2. 实施顺序（全部小改，一个 commit）

| # | 项 | 文件 | 量 |
|---|---|---|---|
| 1 | N1 自动跟随 | App.tsx | ~5 行 |
| 2 | N2 完成提示 | App.tsx | ~15 行 |
| 3 | N3 路径可见 | App.tsx title | ~2 行 |
| 4 | N4 全阶段产物卡 | App.tsx | ~15 行 |
| 5 | N5 改动清单 | kernel.ts | ~10 行 |
| 6 | N6 企微通知 | kernel.ts | ~8 行 |
| 7 | N7 跨项目查看 | App.tsx | ~10 行 |

## 3. F6 云效状态同步（v3 遗留，依赖写闸门实测）

- confirmed → 云效工单状态改"开发中"
- done PASS → 云效子任务状态改"已完成"
- 走 yunxiao-write draft→confirm（人确认一次，批量同步）
- 本轮不实现：写闸门尚未实测过 create，先跑通 N1-N7

## 4. 明确不做

- 重构 WebUI 框架/组件库——545 行薄壳，问题不在框架
- 消息模板/富文本编辑器——纯文本+图片够用
- 实时协作/多用户——单机单人工具（D12）
