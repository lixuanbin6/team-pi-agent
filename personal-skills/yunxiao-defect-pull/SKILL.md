---
name: yunxiao-defect-pull
description: 从云效按迭代拉取缺陷工单并核实修复。Use when 用户要求"拉取某迭代的缺陷"、"按【需求名】前缀筛缺陷"、"核实并修复缺陷"。覆盖 search_workitems 参数坑、详情/截图读取、worktree 归属映射、状态流转规则。
---

# 云效缺陷拉取与核实修复

按标题前缀拉取迭代内缺陷 → 读详情/截图 → 映射到归属 worktree → 按 SDD 流程修复 → 回写状态。

## 红线（先读）

- **修复缺陷前必须先读工单详情**（描述/复现步骤/关联），不要凭标题猜需求。
- 修复必须在**缺陷归属需求的 feature worktree** 里做（见 §6 归属映射）；当前 cwd 钉定在其他 worktree 时，跨 worktree 操作用 `git -C <path>` 显式路径并向用户确认。
- 云效**所有写操作走 /yunxiao/confirm 人工闸门**：起草 → 停下等确认 → 放行窗口内执行。
- 开发工程师不是用户本人的缺陷：只核实/汇报，不抢修（除非用户明确要求）。

## 1. 固定参数

- organizationId: `68b533edefefeec54ed622b6`（慧来客组织，mem0 有记录）
- spaceId/projectId: 从任一迭代内工单 `get_work_item` 的 `space.id` 取（勿硬编码）
- sprintId: `get_work_item` 的 `sprint.id`，或 `list_sprints(projectId=<spaceId>)` 按迭代名查
- 工具发现: 先 `yunxiao_list_tools`；只读走 `yunxiao_call`，写走 `yunxiao_create_task`/`yunxiao_update_task`

## 2. 拉取缺陷列表（search_workitems）

```json
{"organizationId":"<org>","category":"Bug","spaceId":"<space>","sprintId":"<sprint>","workItemTypeId":"<缺陷类型id>","page":1,"perPage":20}
```

实测坑（必看）：
1. `category` **必填**，合法值 `["Req","Risk","Bug","Task","Request","Topic"]`——缺陷是 `Bug`，传 "DEFECT" 会空结果或 400。
2. `workItemTypeId` 先用 `list_work_item_types{organizationId, projectId:<spaceId>, category:"Bug"}` 查（「缺陷」与「线上故障」是两个类型，慧来客实测：缺陷=`37da3a07df4d08aef2e3b393`，线上故障=`bba77181ef64f834248a0175`；换空间须重查）。
3. 返回 `pagination.total` 可能是**空间全量数**（过滤未完全生效）——以 `items[].sprint.id === sprintId` 为准核对，必要时翻页（page/perPage）。
4. 列表项 `description` **恒为空**，富文本详情必须逐条 `get_work_item`。

## 3. 标题前缀过滤（本地做）

- 对 `items[].subject` 按 `【前缀】` 匹配；**严格匹配用户口令的前缀**，近似变体（如「…优化」vs「…变化」）单独列出标注"疑似，未计入"。
- 已关闭（已关闭/Closed）的缺陷默认排除，列存在项即可。

## 4. 读详情（get_work_item）

传内部 `id`（不是 HLKCRM-xxxx；`get_work_item` 也接受 serialNumber）。重点解析：
- `description`（RICHTEXT）：`jsonMLValue` 数组里的纯文本叶子 = 步骤/期待结果；`img.src` 带 `fileIdentifier=<id>` 的是需求截图。
- `assignedTo`（负责人）vs `customFieldValues` 里「开发工程师」字段：非本人名下 → 只汇报。
- `status`、`serialNumber`、`sprint`。

## 5. 看截图（需要时）

预期展示类缺陷（"没有按需求展示"）必须看图：
1. `yunxiao_call get_workitem_file {organizationId, workItemId, fileId:<fileIdentifier>}` → 临时 URL/本地文件
2. `zai_vision_call`（先 `zai_vision_list` 挑工具）分析图 → 提取预期字段/布局

## 6. 归属映射（关键，防修错分支）

```
缺陷标题前缀 = 需求名
  → 找该需求的 feature 分支/worktree：git worktree list 对照分支命名（feature/vN_<slug>_<author>）
  → 精确匹配才动手；零候选或多候选 → 停下列候选给用户
```

**归属 ≠ 当前会话工单 → 硬停（2026-10-29 4137 误改 4100 复盘）**：缺陷归属的 worktree 与当前会话工单不同时，**禁止在当前会话继续修**。正确动作：到该工单的会话（或新开）里做，并把本条从当前汇报中移除标注"归属他单"。同文件 ≠ 同归属——两个需求改同一个 XML 不代表缺陷修在这边。

细则见 git-worktree-flow skill 的 Bug repair 节（禁止新建 fix/* 分支，除非用户明确改规则）。

**会话隔离（防上下文稀释）**：缺陷 ≥3 条时，每条缺陷修完 `/clear` 开新线——历史口径决议自动继承，1.4MB 大会话导致的"忘口径/乱修"不会再有。

## 7. 核实并修复

**缺陷修复不创建云效任务/子任务**（不走「两步任务」流程）——直接在本节流程修，状态流转见 §8。

按 java-sdd-review skill 全流程执行（读码定根因 → 最小修复 → JDK8 `mvn compile -pl <module> -am -q` → 提交推送 feature 分支，禁止 push main/master/force）。提交信息带 `fix: HLKCRM-xxxx <根因与修复要点>`。

**修复落在该分支自身基线上**：上线分支（main 基线）直接加 fix 提交 → MR 到 staging；develop 侧需要时基于 origin/develop 另出独立修复分支（cherry-pick），**禁止互相 merge 或把目标分支拉进功能分支**。双线流程详见仓库 `docs/开发手册/11-Git分支与合并冲突处理规范.md` §3。

**验证前必重启服务（死循环预防）**：edit 代码后本机 9300 等端口跑的还是旧 class——`mvn spring-boot:run` 不热加载。正确顺序：`hlk-restart <模块名>` 一条命令（编译+重启+等就绪）。curl 结果与预期不符时，**第一怀疑是服务没重启**，不要反复 curl 或反复改代码。

有时缺陷已被该分支的 feature/前置提交覆盖（如并发校验挂载）——核实代码路径后标注"已修复待回归"，不要重复改。

## 8. 回写云效（全部走闸门）

- **批量后置**：修复期间不碰任务状态（流转仪式挤占修复注意力），全部修完汇报后一次性批量流转。逐级 `未开始 → 处理中 → 已完成/已取消`，跨级直转 400 拒。
- `yunxiao_update_task` **只有** status/assignedTo/plannedStartAt/plannedEndAt——**改不了描述、发不了评论**；描述纠偏/结论需提示人工在云效贴评论，并在仓库文档声明"以文档为准"。
- 本项目 SQL 结论写云效工单评论（人工粘贴）；无 DDL 需求声明"无 SQL 结论"。

## 输出格式

按缺陷逐条汇报：`工单号 | 标题 | 归属worktree/分支 | 根因 | 动作(已修复commit/待回归/前端联动/他人名下)`，最后列状态流转与剩余项。

## 9. 状态与任务铁律（2026-10-26 追加）
- **已修复必须先过 api-test 实测**：修复未经测试环境接口实测验证，状态一律停在「处理中」，不得直标「已修复」；验证通过才流转「已修复」，无法验证回退「处理中」。
- 新建任务/子任务流程：创建（未开始）→ 流转「处理中」→ 负责人改为自己（assignedTo 传本人用户 id）。
- 工作流限制：缺陷「已修复」不可回退「处理中」（400），故流转前先确认验证状态；「再次打开」的单按 未开始→处理中→已修复 重新走一遍。
